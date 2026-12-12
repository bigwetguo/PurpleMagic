package gmtool

import "testing"

func TestMagicSealSValuesAreRecognizedByProductionPercentRanges(t *testing.T) {
	plan := &randomOptionPlan{Grades: []randomOptionGradeWeight{
		{Grade: 1, Label: "C", Low: 0, High: 25},
		{Grade: 2, Label: "B", Low: 25, High: 50},
		{Grade: 3, Label: "A", Low: 50, High: 75},
		{Grade: 4, Label: "S", Low: 75, High: 100},
	}}
	cases := []struct {
		name string
		low  float64
		high float64
	}{
		{"physical-attack", 14, 98},
		{"speed", 7, 30},
		{"signed-range", -1.6, -6.1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			lo, hi := randomOptionGradeRangeFor(tc.low, tc.high, plan.Grades[3])
			if lo > hi {
				lo, hi = hi, lo
			}
			for value := lo; value <= hi; value++ {
				if got := randomOptionGradeOf(value, randomOptionDecodeValue(randomOptionEncodeValue(tc.low)), randomOptionDecodeValue(randomOptionEncodeValue(tc.high)), plan.Grades); got != 4 {
					t.Fatalf("GM S candidate %d is recognized as grade %d, range=%d..%d source=%v..%v", value, got, lo, hi, tc.low, tc.high)
				}
			}
		})
	}
}
