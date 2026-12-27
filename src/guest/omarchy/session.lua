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

-- The session bus starts before the user desktop. Publish only the user
-- environment needed by activated file choosers, including on older images.
o.exec_on_start("dbus-update-activation-environment HOME XDG_RUNTIME_DIR GDK_BACKEND GSK_RENDERER GTK_A11Y")

hl.config({
  cursor = { no_hardware_cursors = true },
  animations = { enabled = false },
  decoration = { blur = { enabled = false }, shadow = { enabled = false } },
  misc = { disable_hyprland_logo = true, disable_splash_rendering = true },
})

-- Keep Omarchy's default tiling and Super + Q binding.
o.window("^kerndesk-terminal$", { tag = "+terminal", opacity = "0.92 0.88" })
o.rebind("SUPER + RETURN", "Terminal", "foot --app-id=kerndesk-terminal")
o.rebind("ALT + F4", "Close window", hl.dsp.window.close())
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

bind_app("/usr/bin/fuzzel", "SUPER + D", "Search applications", "fuzzel")
bind_app("/usr/local/bin/kerndesk-launch-files", "SUPER + SHIFT + F", "Files", "kerndesk-launch-files")
bind_app("/usr/local/bin/kerndesk-launch-browser", "SUPER + SHIFT + B", "Browser", "kerndesk-launch-browser")
bind_app("/usr/bin/nvim", "SUPER + SHIFT + N", "Editor", "foot --app-id=kerndesk-nvim nvim")
bind_app("/usr/bin/btop", "SUPER + SHIFT + T", "System Monitor", "foot --app-id=kerndesk-btop btop")
