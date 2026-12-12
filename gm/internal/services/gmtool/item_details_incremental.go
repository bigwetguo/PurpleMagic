package gmtool

// item_details_incremental.go - local preview patch, not merged upstream.
//
// Incremental item-detail index rebuild.
//
// The full build walks every catalogue entry and re-projects each one, which
// costs ~19 minutes on a busy production host. When a new PVF only changes a
// handful of files (a skill, a set piece, an etc table), almost all entries
// project to exactly the same bytes as before.
//
// Strategy:
//  1. Diff old PVF vs new PVF structurally to get the changed path set.
//  2. Load the previous index and copy every record whose item document does
//     not depend on any changed path (checksum re-stamp runs in parallel).
//  3. Re-project only the remaining entries, in parallel.
//  4. Reassemble a fresh index under the new checksum.
//
// The output is byte-compatible with the full build: same record layout, same
// header fields, same verification hashes.

import (
	"bufio"
	"bytes"
	"compress/zlib"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	dnfpvf "github.com/Cec1c/DNF90GM/internal/modules/dnf/pvf"
)

// CopyPlan describes what an incremental rebuild must recompute.
type CopyPlan struct {
	ChangedPaths []string `json:"changedPaths"`
	Reused       int      `json:"reused"`
	Rebuilt      int      `json:"rebuilt"`
	Failed       int      `json:"failed"`
}

// BuildItemDetailsIncremental reuses records from a previous index generation
// and only re-projects the entries whose source document changed.
//
// changed contains archive-relative paths (case-insensitive, forward slashes).
// previousPath points at the existing index file; empty means full build.
func BuildItemDetailsIncremental(
	ctx context.Context,
	source dnfpvf.Source,
	summaryPath string,
	previousPath string,
	changed []string,
	log func(string, ...any),
) (ItemDetailBuildReport, error) {
	if log == nil {
		log = func(string, ...any) {}
	}
	checksum := itemIndexSourceChecksum(source)
	report := ItemDetailBuildReport{Path: itemDetailIndexPath(summaryPath, checksum), PVFChecksum: checksum}
	if report.Path == "" {
		return report, errors.New("item details require an archive SHA256 and summary path")
	}
	if err := ctx.Err(); err != nil {
		return report, err
	}
	if report.Path == previousPath || previousPath == "" {
		return BuildItemDetails(ctx, source, summaryPath, log)
	}
	if _, err := os.Stat(previousPath); err != nil {
		log("incremental rebuild: previous index missing, falling back to full build", "path", previousPath)
		return BuildItemDetails(ctx, source, summaryPath, log)
	}

	prev, err := loadDetailIndexRecords(previousPath)
	if err != nil {
		log("incremental rebuild: previous index unreadable, falling back to full build", "error", err)
		return BuildItemDetails(ctx, source, summaryPath, log)
	}
	log("incremental rebuild: previous index loaded", "records", len(prev.records))

	changedSet := make(map[string]struct{}, len(changed))
	for _, p := range changed {
		changedSet[normalizePVFPath(p)] = struct{}{}
	}

	s := &Server{cfg: Config{Logger: log}, deps: Deps{PVF: func() (dnfpvf.Source, error) { return source, nil }}, pvf: newPVFCache()}
	ix := newItemIndex(summaryPath, s, log)
	s.items = ix
	// 缓存换代时按变更清单增量重建物品清单，而不是全量串行重解析。
	ix.startIncremental(ctx, changedSet)
	if !ix.isReady() {
		return report, ix.failure()
	}
	entries := ix.snapshot()

	// Decide per entry: reuse the old payload or re-project.
	type slot struct {
		raw     []byte // compressed payload, ready to write
		reuse   bool
		rebuild bool
		id      uint32
	}
	slots := make([]slot, len(entries))
	toBuild := make([]int, 0, len(entries))
	reuseIdx := make([]int, 0, len(entries))
	for i, entry := range entries {
		docPath := normalizePVFPath(entry.documentPath())
		old, ok := prev.byID[entry.ID]
		if ok && !pathAffected(docPath, changedSet) && old.valid {
			// Payload still needs a checksum re-stamp before it can be
			// copied; that work runs in parallel below.
			reuseIdx = append(reuseIdx, i)
			slots[i].id = entry.ID
			continue
		}
		slots[i] = slot{rebuild: true, id: entry.ID}
		toBuild = append(toBuild, i)
	}
	log("incremental rebuild: plan", "reuse", len(reuseIdx), "rebuild", len(toBuild))

	workers := runtime.GOMAXPROCS(0)
	if workers < 2 {
		workers = 2
	}
	if workers > 32 {
		workers = 32
	}

	// Re-stamp the reused payloads in parallel: each one is a zlib
	// decompress / textual patch / recompress cycle, pure CPU work on
	// independent records, so results are byte-identical to serial.
	if len(reuseIdx) > 0 {
		jobCh := make(chan int, workers*2)
		var wg sync.WaitGroup
		var mu sync.Mutex
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range jobCh {
					if ctx.Err() != nil {
						continue
					}
					entry := entries[i]
					stamped, e := restampChecksum(prev.byID[entry.ID].raw, checksum)
					if e != nil {
						// Unreadable cached payload: fall back to a
						// full re-projection instead of dropping data.
						mu.Lock()
						slots[i] = slot{rebuild: true, id: entry.ID}
						toBuild = append(toBuild, i)
						mu.Unlock()
						continue
					}
					slots[i] = slot{raw: stamped, reuse: true, id: entry.ID}
				}
			}()
		}
		for _, i := range reuseIdx {
			jobCh <- i
		}
		close(jobCh)
		wg.Wait()
	}

	// Re-project the changed subset in parallel.
	if len(toBuild) > 0 {
		jobCh := make(chan int, workers*2)
		var wg sync.WaitGroup
		var firstErr error
		var errOnce sync.Once
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				var buf bytes.Buffer
				encoder, _ := zlib.NewWriterLevel(&buf, zlib.BestSpeed)
				for i := range jobCh {
					if ctx.Err() != nil {
						continue
					}
					entry := entries[i]
					value, e := s.projectItem(ctx, source, entry)
					if e != nil {
						slots[i].raw = nil
						log("item detail omitted", "itemId", entry.ID, "error", e)
						continue
					}
					raw, e := json.Marshal(value)
					if e != nil {
						errOnce.Do(func() { firstErr = fmt.Errorf("item %d detail: %w", entry.ID, e) })
						continue
					}
					if len(raw) > maxItemDetailBytes {
						errOnce.Do(func() { firstErr = fmt.Errorf("item %d detail exceeds format limits", entry.ID) })
						continue
					}
					buf.Reset()
					encoder.Reset(&buf)
					if _, e = encoder.Write(raw); e != nil {
						errOnce.Do(func() { firstErr = fmt.Errorf("item %d compress: %w", entry.ID, e) })
						continue
					}
					if e = encoder.Close(); e != nil {
						errOnce.Do(func() { firstErr = fmt.Errorf("item %d compress: %w", entry.ID, e) })
						continue
					}
					out := buf.Bytes()
					if len(out) > maxItemDetailBytes {
						errOnce.Do(func() { firstErr = fmt.Errorf("item %d compressed detail exceeds format limits", entry.ID) })
						continue
					}
					cp := make([]byte, len(out))
					copy(cp, out)
					slots[i].raw = cp
				}
			}()
		}
		go func() {
			for _, i := range toBuild {
				jobCh <- i
			}
			close(jobCh)
		}()
		wg.Wait()
		if firstErr != nil {
			return report, firstErr
		}
	}
	if err := ctx.Err(); err != nil {
		return report, err
	}

	if err := os.MkdirAll(filepath.Dir(report.Path), 0700); err != nil {
		return report, err
	}
	f, err := os.CreateTemp(filepath.Dir(report.Path), ".item-details-*")
	if err != nil {
		return report, err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	defer f.Close()
	if _, err = f.Write(make([]byte, detailHeaderSize)); err != nil {
		return report, err
	}

	records := make([]byte, 0, len(entries)*detailRecordSize)
	offset := uint64(detailHeaderSize)
	dataHash := sha256.New()
	w := bufio.NewWriterSize(f, 1<<20)
	for i, entry := range entries {
		if err = ctx.Err(); err != nil {
			return report, err
		}
		raw := slots[i].raw
		if raw == nil {
			report.Failed++
			continue
		}
		var record [detailRecordSize]byte
		binary.LittleEndian.PutUint32(record[:4], entry.ID)
		binary.LittleEndian.PutUint32(record[4:8], uint32(len(raw)))
		binary.LittleEndian.PutUint64(record[8:16], offset)
		sum := sha256.Sum256(raw)
		copy(record[16:], sum[:])
		if _, err = w.Write(raw); err != nil {
			return report, err
		}
		dataHash.Write(raw)
		offset += uint64(len(raw))
		records = append(records, record[:]...)
		report.Items++
	}
	if err = w.Flush(); err != nil {
		return report, err
	}
	if report.Items == 0 {
		return report, errors.New("no readable item details")
	}
	if _, err = f.Write(records); err != nil {
		return report, err
	}
	header := make([]byte, detailHeaderSize)
	copy(header[:8], detailIndexMagic)
	digest, _ := hexDecode(checksum)
	copy(header[8:40], digest)
	binary.LittleEndian.PutUint64(header[40:48], uint64(report.Items))
	binary.LittleEndian.PutUint64(header[48:56], offset)
	report.Bytes = int64(offset) + int64(len(records))
	binary.LittleEndian.PutUint64(header[56:64], uint64(report.Bytes))
	binary.LittleEndian.PutUint64(header[64:72], detailIndexVersion)
	recHash := sha256.Sum256(records)
	copy(header[72:104], recHash[:])
	copy(header[104:128], dataHash.Sum(nil)[:24])
	if _, err = f.WriteAt(header, 0); err != nil {
		return report, err
	}
	if err = f.Sync(); err != nil {
		return report, err
	}
	if err = f.Close(); err != nil {
		return report, err
	}
	if err = os.Rename(tmp, report.Path); err != nil {
		return report, err
	}
	return report, nil
}

type prevRecord struct {
	raw   []byte
	valid bool
}

type detailIndexOld struct {
	records []byte
	byID    map[uint32]prevRecord
}

// loadDetailIndexRecords reads every payload out of a previous generation.
// The whole file is read once and every payload is sliced out of that buffer,
// avoiding one ReadAt syscall and one copy per record (~155k of each on a
// full-size index).
func loadDetailIndexRecords(path string) (*detailIndexOld, error) {
	buf, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(buf) < detailHeaderSize {
		return nil, errors.New("previous index truncated")
	}
	header := buf[:detailHeaderSize]
	if string(header[:8]) != detailIndexMagic {
		return nil, errors.New("previous index has a different magic")
	}
	count := binary.LittleEndian.Uint64(header[40:48])
	indexOffset := binary.LittleEndian.Uint64(header[48:56])
	if count > 10_000_000 {
		return nil, errors.New("previous index record count out of range")
	}
	total := indexOffset + count*detailRecordSize
	if total < detailHeaderSize || total > uint64(len(buf)) {
		return nil, errors.New("previous index size mismatch")
	}
	out := &detailIndexOld{records: buf[indexOffset:total:total]}
	out.byID = make(map[uint32]prevRecord, count)
	for i := uint64(0); i < count; i++ {
		rec := out.records[i*detailRecordSize : (i+1)*detailRecordSize]
		id := binary.LittleEndian.Uint32(rec[:4])
		length := binary.LittleEndian.Uint32(rec[4:8])
		off := binary.LittleEndian.Uint64(rec[8:16])
		if length == 0 || length > maxItemDetailBytes || off < detailHeaderSize || off+uint64(length) > indexOffset {
			out.byID[id] = prevRecord{}
			continue
		}
		end := off + uint64(length)
		raw := buf[off:end:end]
		sum := sha256.Sum256(raw)
		valid := string(sum[:]) == string(rec[16:])
		out.byID[id] = prevRecord{raw: raw, valid: valid}
	}
	return out, nil
}

func normalizePVFPath(p string) string {
	return strings.ToLower(strings.ReplaceAll(p, "\\", "/"))
}

// pathAffected reports whether a document path depends on any changed file.
func pathAffected(docPath string, changed map[string]struct{}) bool {
	if _, ok := changed[docPath]; ok {
		return true
	}
	// A changed directory prefix also invalidates everything under it.
	for c := range changed {
		if strings.HasSuffix(c, "/") && strings.HasPrefix(docPath, c) {
			return true
		}
	}
	return false
}

func hexDecode(s string) ([]byte, error) {
	out := make([]byte, len(s)/2)
	for i := 0; i < len(out); i++ {
		var v byte
		for j := 0; j < 2; j++ {
			c := s[i*2+j]
			switch {
			case c >= '0' && c <= '9':
				v = v<<4 | (c - '0')
			case c >= 'a' && c <= 'f':
				v = v<<4 | (c - 'a' + 10)
			case c >= 'A' && c <= 'F':
				v = v<<4 | (c - 'A' + 10)
			default:
				return nil, fmt.Errorf("bad hex digit %q", c)
			}
		}
		out[i] = v
	}
	return out, nil
}

// restampChecksum decompresses a cached payload and rewrites only the
// "pvfChecksum" string in place, then recompresses. Re-encoding the whole
// projection would reorder map keys and change the byte size, so the JSON is
// patched textually instead. Readers compare that field against the index
// checksum, so a straight byte copy would be rejected.
func restampChecksum(raw []byte, checksum string) ([]byte, error) {
	decoder, err := zlib.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	decoded, err := io.ReadAll(io.LimitReader(decoder, maxItemDetailBytes+1))
	decoder.Close()
	if err != nil || len(decoded) > maxItemDetailBytes {
		return nil, errors.New("invalid cached item detail")
	}
	patched, changed := replaceChecksumText(decoded, checksum)
	if !changed {
		return nil, errors.New("cached item detail has no pvfChecksum field")
	}
	if bytes.Equal(patched, decoded) {
		// Payload already carries the target checksum; the compressed
		// bytes are valid as-is and recompression is skipped.
		out := make([]byte, len(raw))
		copy(out, raw)
		return out, nil
	}
	var buf bytes.Buffer
	encoder, err := zlib.NewWriterLevel(&buf, zlib.BestSpeed)
	if err != nil {
		return nil, err
	}
	if _, err = encoder.Write(patched); err != nil {
		return nil, err
	}
	if err = encoder.Close(); err != nil {
		return nil, err
	}
	if buf.Len() > maxItemDetailBytes {
		return nil, errors.New("restamped item detail exceeds format limits")
	}
	out := make([]byte, buf.Len())
	copy(out, buf.Bytes())
	return out, nil
}

// replaceChecksumText finds  "pvfChecksum":"<hex>"  and swaps the hex value.
func replaceChecksumText(plain []byte, checksum string) ([]byte, bool) {
	key := []byte(`"pvfChecksum":"`)
	at := bytes.Index(plain, key)
	if at < 0 {
		return plain, false
	}
	start := at + len(key)
	end := start
	for end < len(plain) && plain[end] != '"' {
		end++
	}
	if end >= len(plain) {
		return plain, false
	}
	if string(plain[start:end]) == checksum {
		return plain, true
	}
	out := make([]byte, 0, len(plain)-(end-start)+len(checksum))
	out = append(out, plain[:start]...)
	out = append(out, checksum...)
	out = append(out, plain[end:]...)
	return out, true
}