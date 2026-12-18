// Examples for .semguard/rules/console-token-in-memory.dl: each line
// marked caught is found; the rest are not.

/** @type {string | null} */
let token = null;
const node = document.createElement("div");
const value = String(node.dataset["value"]);

// Allowed: memory, text, literal attributes, a dialog's open property.
token = value;
node.textContent = value;
node.append(value);
node.setAttribute("type", "button");
node.setAttribute("aria-label", "reason");
const dialog = document.createElement("dialog");
if (dialog.open) {
  dialog.close();
}

// Caught: the token kept beyond memory.
localStorage.setItem("token", token);
sessionStorage.setItem("token", token);
document.cookie = `token=${token}`;
history.replaceState(null, "", `?token=${token}`);
navigator.sendBeacon("/x", token);
location.href = `/admin/console?token=${token}`;
location.assign(`#${token}`);
window.open(`/x?${token}`);
window.name = token;
document.title = token;
navigator.clipboard.writeText(token);
navigation.navigate(`#${token}`);
void navigator.credentials.store(token);

// Caught: HTML sinks and strings run as code.
node.innerHTML = value;
node.insertAdjacentHTML("beforeend", value);
document.write(value);
eval(value);

// Caught: an attribute named by data, or an event handler.
node.setAttribute(value, value);
node.setAttribute("onclick", value);
