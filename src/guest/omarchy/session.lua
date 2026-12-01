-- The packaged config uses UWSM and starts physical-machine provisioning.
-- KernDesk supplies the session bus and starts Quickshell from its launcher.
package.preload["default.hypr.autostart"] = function() end
omarchy_preinstalled_bindings = false

dofile(os.getenv("HOME") .. "/.config/hypr/hyprland.lua")

hl.monitor({ output = "Virtual-1", mode = "preferred", position = "auto", scale = 1 })
hl.env("GDK_SCALE", "1")

hl.config({
  cursor = { no_hardware_cursors = true },
  misc = { disable_hyprland_logo = true, disable_splash_rendering = true },
})

o.window("^kerndesk-terminal$", { float = true, center = true, size = { 720, 390 } })
hl.unbind("SUPER + RETURN")
o.bind("SUPER + RETURN", "Terminal", "foot --app-id=kerndesk-terminal")
hl.unbind("SUPER + CTRL + L")
