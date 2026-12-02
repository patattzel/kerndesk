-- KernDesk container-tuned Omarchy 4.6 look'n'feel overrides.
-- Keeps nested Hyprland crisp and responsive on CPU-rendered Cloudron servers
-- while preserving Omarchy 4.6 themes, Quickshell bar, and tiling workflows.

hl.config({
  general = {
    gaps_in = 4,
    gaps_out = 8,
    border_size = 2,
  },
  decoration = {
    rounding = 6,
    blur = {
      enabled = false,
    },
    shadow = {
      enabled = false,
    },
  },
  animations = {
    enabled = false,
  },
})
