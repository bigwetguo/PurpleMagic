package inventory

// upgrade_friendly.go - local preview patch, not merged upstream.
//
// Friendly upgrade rules toggled by DNFBRIDGE_UPGRADE_FRIENDLY:
//
//	off / 0 / legacy    (default when env missing)
//	    byte-for-byte identical to the original behaviour.
//	on / 1 / friendly   (this patch)
//	    a) success weight is forced to 50000 / 100000 = 50%.
//	    b) a failed roll never destroys the equipment: the penalty is
//	       downgraded to "reset level to 0" instead of "delete the row".

import (
	"os"
	"strings"
)

const (
	UpgradeFriendlyEnv      = "DNFBRIDGE_UPGRADE_FRIENDLY"
	UpgradeFriendlyOn       = "on"
	UpgradeFriendlyOff      = "off"
	UpgradeFriendlyPercent  = 50
	upgradeFriendlyWeightPt = int64(currentUpgradeSuccessBase) * UpgradeFriendlyPercent / 100
)

// upgradeFriendlyActive reports whether the friendly rules are enabled.
func upgradeFriendlyActive() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(UpgradeFriendlyEnv))) {
	case UpgradeFriendlyOn, "1", "true", "yes":
		return true
	default:
		return false
	}
}

// upgradeFriendlySuccessWeight forces the roll weight to 50%.
func upgradeFriendlySuccessWeight() int {
	return int(upgradeFriendlyWeightPt)
}
