import { catalog, type AppAction, type AppId, type AppStates } from "../server/catalog-data.js";

export function wireCatalog(button: HTMLButtonElement, dialog: HTMLDialogElement, frame: HTMLIFrameElement) {
  const list = dialog.querySelector<HTMLElement>("#catalog-list")!;
  const message = dialog.querySelector<HTMLElement>("#catalog-status")!;
  const retry = dialog.querySelector<HTMLButtonElement>("#catalog-retry")!;
  let pending = false;

  function render(states: AppStates, focus?: AppId) {
    list.replaceChildren();
    for (const { id, name, description } of catalog) {
      const row = document.createElement("div");
      row.className = "catalog-app";
      const icon = new Image(44, 44);
      icon.alt = "";
      icon.src = `/catalog/${id}.svg`;
      const details = document.createElement("div");
      const heading = document.createElement("strong");
      heading.textContent = name;
      const note = document.createElement("p");
      note.textContent = description;
      details.append(heading, note);
      const actions = document.createElement("div");
      actions.className = "catalog-actions";
      row.append(icon, details, actions);
      list.append(row);
      function control(action: AppAction, label: string) {
        const item = document.createElement("button");
        item.className = "btn btn-ghost";
        item.dataset.action = action;
        item.textContent = label;
        item.setAttribute("aria-label", `${label} ${name}`);
        item.onclick = () => void update({ id, action, name });
        actions.append(item);
      }
      switch (states[id]) {
        case "available": control("add", "Add"); break;
        case "added": control("open", "Open"); control("remove", "Remove"); break;
        default:
          actions.textContent = "Custom shortcut";
          note.textContent = `kerndesk-${id}.desktop is already in use.`;
      }
      if (focus === id) actions.querySelector("button")?.focus({ preventScroll: true });
    }
  }

  async function update(change?: { id: AppId; action: AppAction; name: string }) {
    if (pending) return;
    pending = true;
    retry.hidden = true;
    list.inert = true;
    list.setAttribute("aria-busy", "true");
    message.textContent = change?.action === "open" ? `Opening ${change.name}…` : "Checking launcher…";
    try {
      const response = await fetch("/api/desktop/apps", {
        method: change ? "POST" : "GET",
        headers: { "Content-Type": "application/json" },
        body: change && JSON.stringify({ id: change.id, action: change.action }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await response.json();
      if (!response.ok || !data.states) {
        message.textContent = data.error || "Could not load apps. Try again.";
        retry.hidden = false;
        return;
      }
      if (!dialog.open) return;
      list.inert = false;
      render(data.states, change?.id);
      if (change?.action === "open") {
        dialog.close();
        frame.focus();
      } else {
        message.textContent = !change ? "Only your shortcuts change. Files and open windows stay in place."
          : change.action === "add" ? `${change.name} added. Open it here or from the launcher.`
          : `${change.name} removed from your launcher. Your files are safe.`;
      }
    } catch {
      message.textContent = "Could not reach the catalog. Check your connection.";
      retry.hidden = false;
    } finally {
      pending = false;
      list.inert = false;
      list.removeAttribute("aria-busy");
    }
  }

  retry.onclick = () => void update();
  button.onclick = () => {
    list.replaceChildren();
    dialog.showModal();
    void update();
  };
}
