-- The packaged config uses UWSM and starts physical-machine provisioning.
-- KernDesk supplies the session bus and starts Quickshell from its launcher.
package.preload["default.hypr.autostart"] = function() end
omarchy_preinstalled_bindings = false

dofile(os.getenv("HOME") .. "/.config/hypr/hyprland.lua")

hl.monitor({ output = "Virtual-1", mode = "preferred", position = "auto", scale = 1 })
hl.env("GDK_SCALE", "1")
hl.env("XDG_SESSION_TYPE", "wayland")
hl.env("XDG_CURRENT_DESKTOP", "Hyprland")
hl.env("GDK_BACKEND", "wayland,x11")
hl.env("QT_QPA_PLATFORM", "wayland;xcb")
hl.env("ELECTRON_OZONE_PLATFORM_HINT", "wayland")
hl.env("ADW_DISABLE_PORTAL", "1")
hl.env("GTK_USE_PORTAL", "0")

hl.config({
  cursor = { no_hardware_cursors = true },
  animations = { enabled = false },
  decoration = { blur = { enabled = false }, shadow = { enabled = false } },
  misc = { disable_hyprland_logo = true, disable_splash_rendering = true },
})

o.window("^kerndesk-terminal$", { float = true, center = true, size = { 720, 390 } })
hl.unbind("SUPER + RETURN")
o.bind("SUPER + RETURN", "Terminal", "foot --app-id=kerndesk-terminal")
o.bind("ALT + F4", "Close window", "hyprctl -i 0 dispatch killactive")
o.bind("SUPER + Q", "Close window", "hyprctl -i 0 dispatch killactive")
hl.unbind("SUPER + CTRL + L")

-- Guest applications use the current display and session bus directly.
local function bind_app(binary, keys, label, command)
  local file = io.open(binary, "r")
  if file then
    file:close()
    hl.unbind(keys)
    o.bind(keys, label, command)
  end
end

bind_app("/usr/bin/fuzzel", "SUPER + SPACE", "Applications", "fuzzel")
bind_app("/usr/local/bin/kerndesk-launch-files", "SUPER + SHIFT + F", "Files", "kerndesk-launch-files")
bind_app("/usr/local/bin/kerndesk-launch-browser", "SUPER + SHIFT + B", "Browser", "kerndesk-launch-browser")
bind_app("/usr/bin/nvim", "SUPER + SHIFT + N", "Editor", "foot --app-id=kerndesk-nvim nvim")
bind_app("/usr/bin/btop", "SUPER + SHIFT + T", "System Monitor", "foot --app-id=kerndesk-btop btop")
bind_app("/usr/local/bin/kerndesk-launch-office", "SUPER + SHIFT + O", "Office", "kerndesk-launch-office")
bind_app("/usr/local/bin/kerndesk-cycle-wallpaper", "SUPER + CTRL + SPACE", "Next Wallpaper", "kerndesk-cycle-wallpaper")
