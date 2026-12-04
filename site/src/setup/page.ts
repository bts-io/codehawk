import { errorText, formToRequest, githubUrl, installState, requestHeaders, secretSettingsUrl } from "./form";
interface Catalog { providers: string[]; models: Record<string, string[]>; upstreams: string[]; roles: string[]; cap_jobs: string[]; secrets: Record<string, string> }
interface Settings { source: string; pull_url?: string | null; editable: boolean; reason: string | null; connection?: "custom"; locked_roles: string[]; form: { provider: string; model: string; cloudflare?: { account_id: string; gateway_id: string; upstream: string }; jobs: Record<string, { model: string }>; caps: Record<string, number | null> } | null }
class ApiError extends Error { constructor(message: string, readonly field?: string, readonly code?: string) { super(message); } }
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const select = (id: string) => el<HTMLSelectElement>(id);
const input = (id: string) => el<HTMLInputElement>(id);
const form = el<HTMLFormElement>("settings"), error = el("setup-error"), status = el("setup-status"), save = el<HTMLButtonElement>("save");
const labels: Record<string, string> = { openai: "OpenAI", anthropic: "Anthropic", google: "Google", cloudflare: "Cloudflare AI Gateway" };
let csrf = "", generation = 0, busy = false;
let catalog: Catalog;
let locked = new Set<string>();
let fileSettings: Settings["form"] = null;
const keepConnection = () => fileSettings !== null && select("provider").value === "";
const provider = () => keepConnection() ? fileSettings!.provider : select("provider").value;
const parts = (id: string, name: string) => [...el(id).querySelectorAll<HTMLElement>(`[${name}]`)];
function stepDone(id: string, done: boolean) {
  el(id).toggleAttribute("data-done", done);
  for (const node of parts(id, "data-done-badge")) node.hidden = !done;
  for (const node of parts(id, "data-step-todo")) node.hidden = done;
  for (const node of parts(id, "data-step-done")) node.hidden = !done;
}
function stepReady(id: string, ready: boolean) {
  for (const node of parts(id, "data-step-todo")) node.hidden = ready;
  for (const node of parts(id, "data-step-ready")) node.hidden = !ready;
}
function resetFollowingSteps() {
  stepDone("step-model", false); stepReady("step-key", false); stepReady("step-merge", false);
  el("key-custom").hidden = true; el("no-pull").hidden = true;
}
function showPull(raw: string | null | undefined) {
  const href = githubUrl(raw);
  if (href) el<HTMLAnchorElement>("pull-link").href = href;
  stepReady("step-merge", Boolean(href)); el("no-pull").hidden = Boolean(href);
  if (!href) for (const node of parts("step-merge", "data-step-todo")) node.hidden = true;
}
function refreshKey() {
  const repository = select("repository").value, secret = catalog.secrets[provider()], link = secretSettingsUrl(repository);
  const ready = Boolean(secret && link && !form.hidden);
  stepReady("step-key", ready); el("key-custom").hidden = ready || form.hidden || !repository;
  if (!el("key-custom").hidden) for (const node of parts("step-key", "data-step-todo")) node.hidden = true;
  if (!ready) return;
  el("key-repository").textContent = repository; el("secret-name").textContent = secret!; el<HTMLAnchorElement>("secret-link").href = link!;
}
// The dev server has no setup API: it answers from canned data instead (see preview.ts). Production builds drop this branch.
const preview = import.meta.env.DEV ? new URL(location.href).searchParams.get("preview") : null;
async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = import.meta.env.DEV ? await (await import("./preview")).previewFetch(path, init, preview) : await fetch(path, { ...init, credentials: "same-origin" });
  if (response.status === 204) return undefined as T;
  if (!response.headers.get("content-type")?.includes("application/json")) throw new ApiError("The setup service did not answer. Reload the page in a moment.");
  const data = await response.json();
  if (!response.ok) throw new ApiError(typeof data.message === "string" ? data.message : "The request did not complete. Try again.", data.field, data.error);
  return data as T;
}
function signedOut() { generation++; csrf = ""; el("signed-in").hidden = true; el("signed-out").hidden = false; form.hidden = true; resetFollowingSteps(); }
function showError(cause: unknown) {
  error.textContent = cause instanceof Error ? cause.message : "The request did not complete. Try again.";
  if (!(cause instanceof ApiError)) return;
  if (cause.code === "signed_out") signedOut();
  if (cause.field) {
    const target = [...document.querySelectorAll<HTMLElement>("[data-field]")].find((n) => n.dataset.field === cause.field);
    const message = [...document.querySelectorAll<HTMLElement>("[data-error-for]")].find((n) => n.dataset.errorFor === cause.field);
    target?.setAttribute("aria-invalid", "true");
    if (message) { message.textContent = cause.message; message.id = `error-${cause.field}`; target?.setAttribute("aria-describedby", message.id); }
    target?.focus();
  }
}
function clearErrors() {
  error.textContent = "";
  for (const node of document.querySelectorAll("[aria-invalid]")) { node.removeAttribute("aria-invalid"); node.removeAttribute("aria-describedby"); }
  for (const node of document.querySelectorAll("[data-error-for]")) node.textContent = "";
}
function options(target: HTMLSelectElement, choices: string[], value = "", inherit = false, names: Record<string, string> = {}) {
  target.replaceChildren();
  if (inherit) target.add(new Option("Use the default model", ""));
  for (const choice of choices) target.add(new Option(names[choice] ?? choice, choice));
  if (value && !choices.includes(value)) target.add(new Option(`${value} (from the file)`, value));
  if (value || inherit) target.value = value;
}
function models(): string[] {
  const name = provider();
  const key = name === "cloudflare" ? (keepConnection() ? fileSettings?.cloudflare?.upstream : select("upstream").value) : name;
  return key && Object.hasOwn(catalog.models, key) ? catalog.models[key]! : [];
}
function label(key: string): string { return key.split("_").map((part) => part === "pr" ? "PR" : part[0]!.toUpperCase() + part.slice(1)).join(" "); }
function fieldError(field: string) { const node = document.createElement("p"); node.dataset.errorFor = field; node.className = "setup-error setup-field-error"; return node; }
function keepConfirmationDifferent() {
  if (keepConnection() || locked.has("weekly_confirm")) return;
  const confirm = select("job-weekly_confirm");
  if (!confirm) return;
  const fallback = select("model").value;
  const finders = ["weekly_security", "weekly_bug"].map((role) => locked.has(role) ? "" : select(`job-${role}`)?.value || fallback);
  if (!confirm.value || finders.includes(confirm.value)) confirm.value = models().find((model) => !finders.includes(model)) ?? "";
}
function refreshModels(value: Settings["form"] = null) {
  const keep = keepConnection();
  const choices = models();
  options(select("model"), choices, keep ? "" : value?.model || choices[0]);
  el("default-model").hidden = keep;
  el("file-connection").hidden = !keep;
  el("cloudflare").hidden = keep || provider() !== "cloudflare";
  input("account-id").disabled = input("gateway-id").disabled = el("cloudflare").hidden;
  const note = el("key-note"), code = document.createElement("code"); code.textContent = catalog.secrets[provider()] ?? "";
  note.hidden = keep;
  note.replaceChildren(document.createTextNode("Your key goes in the Actions secret "), code, document.createTextNode(". Step 3 links to the page where you add it. Code Hawk never sees it here."));
  const jobs = el("jobs"); jobs.replaceChildren();
  for (const role of catalog.roles) {
    const row = document.createElement("tr"), heading = document.createElement("th"), cell = document.createElement("td"); heading.scope = "row";
    if (locked.has(role) || (keep && !choices.length)) { heading.textContent = label(role); cell.textContent = "Set in the file"; }
    else {
      const name = document.createElement("label"); name.htmlFor = `job-${role}`; name.textContent = label(role); heading.append(name);
      const target = document.createElement("select"); target.id = `job-${role}`; target.dataset.field = `jobs.${role}.model`;
      options(target, choices, (keep ? fileSettings : value)?.jobs[role]?.model ?? "", true);
      target.addEventListener("change", () => { if (role !== "weekly_confirm") keepConfirmationDifferent(); }); cell.append(target, fieldError(`jobs.${role}.model`));
    }
    row.append(heading, cell); jobs.append(row);
  }
  keepConfirmationDifferent(); refreshKey();
}
function fillSettings(settings: Settings) {
  locked = new Set(settings.locked_roles);
  const value = settings.form;
  fileSettings = settings.connection === "custom" ? value : null;
  options(select("provider"), catalog.providers, fileSettings ? "" : value?.provider || "openai", false, labels);
  if (fileSettings) {
    select("provider").add(new Option("Keep the provider and model from the file", ""), 0);
    select("provider").value = "";
    el("file-provider").textContent = fileSettings.provider;
    el("file-model").textContent = fileSettings.model;
  }
  options(select("upstream"), catalog.upstreams, value?.cloudflare?.upstream ?? "openai", false, labels);
  input("account-id").value = value?.cloudflare?.account_id ?? ""; input("gateway-id").value = value?.cloudflare?.gateway_id ?? "";
  const caps = el("caps"); caps.replaceChildren();
  for (const job of catalog.cap_jobs) {
    const wrapper = document.createElement("div"), name = document.createElement("label"), amount = document.createElement("input"); wrapper.className = "setup-cap";
    name.htmlFor = `cap-${job}`; name.textContent = `${label(job)} (USD)`;
    amount.id = `cap-${job}`; amount.type = "number"; amount.min = "0.01"; amount.max = "10000"; amount.step = "0.01"; amount.dataset.field = `caps.${job}`;
    const cap = value?.caps[job]; amount.value = cap == null ? "" : String(cap); amount.disabled = cap === null;
    const checkLabel = document.createElement("label"), check = document.createElement("input"); check.id = `no-cap-${job}`; check.type = "checkbox"; check.checked = cap === null;
    check.addEventListener("change", () => { amount.disabled = check.checked; }); checkLabel.append(check, document.createTextNode("No cap"));
    wrapper.append(name, amount, checkLabel, fieldError(`caps.${job}`)); caps.append(wrapper);
  }
  refreshModels(value);
  save.textContent = settings.source === "setup_pull" ? "Add to the setup pull request" : "Open pull request";
  form.hidden = !settings.editable;
  showPull(settings.pull_url); refreshKey();
  if (!settings.editable) error.textContent = settings.reason === "not_an_object" ? "The current settings file is not an object. Fix it in the repository, then reload this page." : "The current settings file is not valid JSON. Fix it in the repository, then reload this page.";
}
select("provider").addEventListener("change", () => refreshModels());
select("upstream").addEventListener("change", () => refreshModels());
select("model").addEventListener("change", keepConfirmationDifferent);
select("repository").addEventListener("change", async () => {
  const current = ++generation; form.hidden = true; el("result").replaceChildren(); clearErrors(); resetFollowingSteps();
  if (!select("repository").value) return;
  status.textContent = "Reading settings.";
  try { const settings = await api<Settings>(`/setup/api/settings?repository=${encodeURIComponent(select("repository").value)}`); if (current === generation) fillSettings(settings); }
  catch (cause) { if (current === generation) showError(cause); }
  finally { if (current === generation) status.textContent = ""; }
});
form.addEventListener("submit", async (event) => {
  event.preventDefault(); if (busy) return;
  clearErrors(); busy = true; save.disabled = true; select("repository").disabled = true; el("result").replaceChildren(); status.textContent = "Saving settings.";
  const fields = [...form.querySelectorAll("fieldset")];
  for (const field of fields) field.disabled = true;
  try {
    const keep = keepConnection();
    const jobs: Record<string, string> = {};
    for (const role of catalog.roles) {
      const target = select(`job-${role}`);
      if (target && (!keep || target.value !== (fileSettings?.jobs[role]?.model ?? ""))) jobs[role] = target.value;
    }
    const request = formToRequest({ repository: select("repository").value, jobs,
      ...(keep ? { connection: "custom" } : { provider: provider(), model: select("model").value,
        cloudflare: { account_id: input("account-id").value, gateway_id: input("gateway-id").value, upstream: select("upstream").value },
      }),
      caps: Object.fromEntries(catalog.cap_jobs.map((job) => [job, { value: input(`cap-${job}`).value, noCap: input(`no-cap-${job}`).checked }])),
    });
    const result = await api<{ changed: boolean; pull_url: string | null }>("/setup/api/settings", { method: "POST", headers: requestHeaders(csrf), body: JSON.stringify(request) });
    if (!result.changed) el("result").textContent = "Nothing changed.";
    else {
      const link = document.createElement("a"), href = githubUrl(result.pull_url); if (!href) throw new Error("The pull request address was not valid.");
      link.textContent = "Pull request ready"; link.href = href; el("result").append(link); save.textContent = "Add to the setup pull request";
      showPull(href);
    }
    if (fileSettings) {
      if (keep) {
        for (const [role, model] of Object.entries(jobs)) {
          if (model) fileSettings.jobs[role] = { model };
          else delete fileSettings.jobs[role];
        }
      } else {
        fileSettings = null;
        select("provider").options[0]?.remove();
      }
    }
    stepDone("step-model", keep || models().includes(select("model").value));
  } catch (cause) { showError(cause); }
  finally {
    for (const field of fields) field.disabled = false;
    busy = false; save.disabled = false; select("repository").disabled = false; status.textContent = "";
  }
});
el("sign-out").addEventListener("click", async () => {
  clearErrors(); try { await api("/setup/api/logout", { method: "POST", headers: requestHeaders(csrf), body: "{}" }); location.reload(); } catch (cause) { showError(cause); }
});
const copy = el<HTMLButtonElement>("copy-secret");
if (navigator.clipboard) {
  copy.hidden = false;
  copy.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(el("secret-name").textContent ?? ""); copy.textContent = "Copied"; el("copy-status").textContent = "Secret name copied."; }
    catch { copy.textContent = "Copy failed"; el("copy-status").textContent = "Could not copy. Select the name instead."; }
    setTimeout(() => { copy.textContent = "Copy name"; el("copy-status").textContent = ""; }, 2400);
  });
}
async function start() {
  const query = new URL(location.href).searchParams, queryError = errorText(query.get("error")), install = installState(query.get("setup_action"));
  history.replaceState(null, "", "/setup/"); if (queryError) error.textContent = queryError;
  if (install === "installed") stepDone("step-install", true);
  el("install-request").hidden = install !== "requested";
  try {
    catalog = await api<Catalog>("/setup/api/catalog"); const identity = await api<{ login: string; csrf: string }>("/setup/api/session"); csrf = identity.csrf;
    el("identity").textContent = `Signed in as ${identity.login}`; el("signed-in").hidden = false;
    const list = await api<{ repositories: { full_name: string }[]; truncated: boolean }>("/setup/api/repositories");
    options(select("repository"), list.repositories.map((r) => r.full_name)); select("repository").add(new Option("Choose a repository", ""), 0); select("repository").value = "";
    el("no-repositories").hidden = list.repositories.length > 0; el("truncated").hidden = !list.truncated;
    if (list.repositories.length > 0) { stepDone("step-install", true); el("install-request").hidden = true; }
    if (list.repositories.length === 1) { select("repository").value = list.repositories[0]!.full_name; select("repository").dispatchEvent(new Event("change")); }
  } catch (cause) { if (cause instanceof ApiError && cause.code === "signed_out") signedOut(); else { signedOut(); showError(cause); } }
  finally { status.textContent = ""; }
}
void start();
