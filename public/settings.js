import { request, row, group } from "./preferences.js";
import { notificationSettings } from "./notifications.js";
import { storagePage } from "./storage.js";
import { $, h, icon, api, button, copyText, confirmAction, guard, toast, fmtN } from "./ui.js";
import { family } from "./families.js";
import { mountCatalog } from "./catalog.js";

const body = $("settings-body"),
  controls = $("settings-actions"),
  tabs = $("settings-tabs");
const editor = $("provider-edit");
const vault = { keychain: "系统钥匙串", "secret-service": "系统密钥库", session: "本次会话" };
const skillIcons = { codex: "codex-color", claude: "claudecode-color", antigravity: "antigravity-color" };
let view;
const field = (name, input, help) =>
  h("label", { class: "pref-field" }, h("b", {}, name), input, help && h("small", {}, help));
const note = (text) => h("small", { class: "pref-note" }, icon("lock"), text);
const link = (text, href, cls = "link") => h("a", { class: cls, href }, text, icon("right"));
let reviewedVersion;
function previewButton() {
  return button(
    "预览",
    async () => {
      const route = location.hash;
      const [{ preview }, file] = await Promise.all([
        import("./skill-preview.js"),
        request("/skills/preview"),
      ]);
      if (location.hash !== route || $("skill-preview").open) return;
      preview(file);
      reviewedVersion = file.version;
    },
    "link",
    "eye",
  );
}
const installSkill = (id) => request("/skills/" + id, { version: reviewedVersion });
function storageNotice(data) {
  return data.storage === "session"
    ? "系统密钥库不可用，密钥仅在本次服务运行期间有效。"
    : "密钥保存在" + vault[data.storage] + "中。";
}

export async function editProvider(id) {
  if (editor.open) return;
  const route = location.hash;
  const data = await request();
  if (editor.open || route !== location.hash) return;
  const provider = data.providers.find((p) => p.id === id);
  if (id && !provider) throw Error("未找到该平台");
  const editable = !provider || provider.editableURL;
  const title = provider?.name || "添加平台";
  $("provider-title").replaceChildren(
    family(null, id) || icon("model"),
    h("span", { class: "ellipsis" }, title),
  );
  const name = h("input", {
    class: "input",
    placeholder: "my_provider",
    value: id || "",
    maxLength: 64,
    autocomplete: "off",
    pattern: "[a-z][a-z0-9_]*",
    required: true,
  });
  const url = h("input", {
    class: "input",
    type: "url",
    placeholder: "https://api.example.com/v1",
    value: provider?.baseURL || "",
    autocomplete: "off",
    required: true,
  });
  const key = h("input", {
    class: "input",
    type: "password",
    required: !editable,
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: false,
    maxLength: 4096,
    "data-1p-ignore": "true",
    "data-lpignore": "true",
    placeholder: provider?.maskedKey ? "输入新密钥" : "输入 API Key",
  });
  const reveal = h(
    "button",
    {
      class: "icon",
      type: "button",
      "aria-label": "显示密钥",
      "aria-pressed": "false",
      disabled: true,
      onclick: () => {
        const show = key.type === "password";
        key.type = show ? "text" : "password";
        reveal.setAttribute("aria-pressed", String(show));
        reveal.setAttribute("aria-label", show ? "隐藏密钥" : "显示密钥");
      },
    },
    icon("eye"),
  );
  function reset() {
    key.value = "";
    key.type = "password";
    reveal.disabled = true;
    reveal.setAttribute("aria-pressed", "false");
    reveal.setAttribute("aria-label", "显示密钥");
  }
  key.oninput = () => {
    if (!key.value) reset();
    else reveal.disabled = false;
  };
  const info = h(
    "div",
    { class: "provider-info" },
    h("small", {}, storageNotice(data)),
    provider?.source === "env" && h("small", {}, "保存后优先使用新密钥，环境配置保留。"),
  );
  const endpoint =
    provider && !editable
      ? h("div", { class: "endpoint" }, h("small", {}, "请求地址"), h("span", {}, provider.baseURL))
      : field("基础地址", url);
  const error = h("small", { class: "bad", role: "alert" });
  const submit = h(
    "button",
    { type: "submit", class: "btn primary" },
    data.storage === "session" ? "仅本次使用" : "保存",
  );
  const remove =
    provider?.removable &&
    button(
      editable ? "移除平台" : "移除密钥",
      async () => {
        if (
          await confirmAction(
            "移除「" + provider.name + "」的配置",
            editable ? "后续请求将无法使用此平台。" : "如有环境配置，移除后将恢复使用。",
            "移除",
            { danger: true },
          )
        )
          await change("/providers/" + id + "/remove", {}, "已移除配置");
      },
      "link bad",
    );
  const form = h(
    "form",
    { autocomplete: "off" },
    h(
      "div",
      { class: "pref-form" },
      !provider && field("平台 ID", name, "小写字母开头，可用数字和下划线。"),
      endpoint,
      h(
        "div",
        { class: "pref-field" },
        h(
          "label",
          { htmlFor: "entry-key" },
          "API Key",
          provider?.maskedKey && h("small", {}, provider.maskedKey),
        ),
        h("div", { class: "key-field" }, key, reveal),
        editable && h("small", {}, "留空使用匿名访问。"),
      ),
      info,
      error,
    ),
    h(
      "footer",
      { class: "modal-foot" },
      remove,
      button("取消", () => editor.close()),
      submit,
    ),
  );
  key.id = "entry-key";
  let busy = false;
  async function change(path, payload, notice) {
    if (busy) return;
    busy = true;
    submit.disabled = true;
    if (remove) remove.disabled = true;
    error.textContent = "";
    const response = request(path, payload);
    reset();
    try {
      const updated = await response;
      if (editor.contains(form) && editor.open) editor.close();
      if (view?.refresh) view.refresh(updated);
      toast(notice);
    } catch (e) {
      error.textContent = e.message;
    } finally {
      busy = false;
      submit.disabled = false;
      if (remove) remove.disabled = false;
    }
  }
  const send = guard(async () => {
    const providerId = id || name.value.trim();
    if (!id && data.providers.some((p) => p.id === providerId)) throw Error("此平台已存在");
    if (
      editable &&
      provider?.maskedKey &&
      !key.value.trim() &&
      !(await confirmAction("改为匿名访问", "将移除此平台的密钥。", "移除密钥", { danger: true }))
    )
      return;
    if (!editor.open) return;
    await change(
      "/providers/" + encodeURIComponent(providerId),
      { apiKey: key.value.trim(), ...(editable && { baseURL: url.value.trim() }) },
      "已保存平台配置",
    );
  });
  form.onsubmit = (event) => {
    event.preventDefault();
    send();
  };
  $("provider-fields").replaceChildren(form);
  editor.showModal();
  (provider ? key : name).focus();
  return new Promise((resolve) =>
    editor.addEventListener(
      "close",
      () => {
        reset();
        resolve();
      },
      { once: true },
    ),
  );
}

function catalogLabel(p) {
  const c = p.catalog;
  if (c.state === "loading") return "更新中…";
  if (c.state === "error") return "更新失败";
  if (c.state === "ready") return fmtN(c.count) + " 个模型";
  return p.models ? "模型目录" : p.reference ? "参考价" : "";
}

function renderProviders(data) {
  const providers = [...data.providers].sort((a, b) => Number(b.configured) - Number(a.configured));
  const list = group();
  for (const p of providers) {
    const source = {
      env: "环境变量",
      saved: vault[data.storage],
      session: "本次会话",
      none: p.custom ? "匿名访问" : "未配置",
    }[p.source];
    const status = h(
      "div",
      { class: "pref-secret" },
      p.maskedKey && h("code", {}, p.maskedKey),
      h("small", {}, source),
    );
    const models = link(
      catalogLabel(p),
      "#settings/models?provider=" + encodeURIComponent(p.id),
      "link pref-models",
    );
    models.hidden = !p.models && !p.reference;
    models.title = p.catalog.error || "查看模型";
    if (p.catalog.state === "error") models.classList.add("bad");
    const action = button(p.removable || p.maskedKey ? "管理" : "配置", () => editProvider(p.id), "btn sm");
    action.setAttribute("aria-label", action.textContent + " " + p.name);
    list.append(
      row(family(null, p.id) || icon("model"), p.name, p.id !== p.name ? p.id : null, status, models, action),
    );
  }
  list.classList.add("pref-providers");
  body.replaceChildren(list, note(storageNotice(data)));
}

function modelPage(page, data) {
  page.dispose?.();
  const root = h("section", { class: "catalog-content surface" });
  const status = h("small", { class: "pref-note" });
  body.replaceChildren(root, status);
  page.dispose = mountCatalog(root, {
    initial: page.provider,
    providers: data.providers,
    edit: guard(editProvider),
    selected: (p) => {
      page.provider = p.id;
      const c = p.catalog;
      status.textContent = [
        p.name,
        c.error,
        c.updatedAt ? "最近更新 " + new Date(c.updatedAt).toLocaleString() : catalogLabel(p),
      ]
        .filter(Boolean)
        .join(" · ");
      status.classList.toggle("bad", !!c.error);
    },
  });
}
async function providerPage(page) {
  const models = page.name === "models";
  const refresh = button(
    "刷新目录",
    async () => {
      refresh.disabled = true;
      refresh.classList.add("spinning");
      try {
        const data = await request("/refresh", {});
        if (page !== view) return;
        page.refresh(data);
        const failed = data.providers.filter((p) => p.catalog.error || p.referenceCatalog?.error);
        if (failed.length) toast(failed.map((p) => p.name).join("、") + " 更新失败", "error");
        else toast("已刷新模型与价格");
      } finally {
        refresh.disabled = false;
        refresh.classList.remove("spinning");
      }
    },
    "btn glass",
    "refresh",
  );
  controls.replaceChildren(refresh);
  if (!models) controls.append(button("添加平台", () => editProvider(), "btn primary", "plus"));
  page.refresh = (data) => {
    if (view !== page) return;
    clearTimeout(page.timer);
    if (models) modelPage(page, data);
    else renderProviders(data);
    if (!models && data.providers.some((p) => p.catalog.state === "loading"))
      page.timer = setTimeout(
        () =>
          request()
            .then(page.refresh)
            .catch(() => {}),
        1400,
      );
  };
  page.refresh(await request());
}

async function agentPage(page, guide) {
  const skills = await request("/skills");
  if (view !== page) return;
  const card = group(
    ...skills.map((skill) => {
      const label = {
        missing: "安装",
        installed: "已安装",
        conflict: "已有同名 Skill",
        update: "更新",
      };
      const logo = h("img", {
        class: "family",
        src: "/icons/" + skillIcons[skill.id] + ".svg",
        alt: "",
        width: 28,
        height: 28,
      });
      const action = button(
        label[skill.status],
        async () => {
          action.disabled = true;
          try {
            const installed = await installSkill(skill.id);
            if (view !== page) return;
            action.replaceChildren(icon("check"), label[installed.status]);
            action.setAttribute("aria-label", skill.name + " 已安装");
            action.className = "install-state";
            toast("已安装到 " + skill.name);
          } catch (e) {
            action.disabled = false;
            throw e;
          }
        },
        "btn sm primary",
        "download",
      );
      if (skill.status !== "missing" && skill.status !== "update") {
        action.className = "install-state";
        action.replaceChildren(...(skill.status === "installed" ? [icon("check")] : []), label[skill.status]);
        action.disabled = true;
      }
      action.setAttribute("aria-label", label[skill.status] + " " + skill.name);
      return row(logo, skill.name, skill.path, action);
    }),
  );
  body.replaceChildren(
    h("div", { class: "skill-title" }, h("h2", {}, "Parallax Skill"), previewButton()),
    card,
    h("small", { class: "pref-note" }, "安装后在新会话中使用 parallax。当前服务 " + location.origin),
    h("h2", {}, "Python"),
    group(
      row(
        icon("terminal"),
        "Python 客户端",
        "支持 Python 3.9 及以上版本",
        button("接入示例", guide, "btn sm", "right"),
      ),
    ),
  );
}

function selectSetting(title, items, current, change) {
  const bar = h("div", { class: "segmented", role: "group", "aria-label": title });
  for (const [key, name] of Object.entries(items))
    bar.append(
      h(
        "button",
        {
          dataset: { value: key },
          "aria-pressed": String(current === key),
          onclick: () => {
            change(key);
            for (const b of bar.children) b.setAttribute("aria-pressed", String(b.dataset.value === key));
          },
        },
        name,
      ),
    );
  return bar;
}
async function generalPage(page, options) {
  const info = await api("/api/status");
  if (view !== page) return;
  body.replaceChildren(
    group(
      row(
        icon("theme"),
        "外观",
        null,
        selectSetting(
          "外观",
          { auto: "跟随系统", light: "浅色", dark: "深色" },
          document.documentElement.dataset.theme,
          options.setTheme,
        ),
      ),
      row(
        icon("waves"),
        "背景动效",
        null,
        selectSetting(
          "背景动效",
          { auto: "跟随系统", still: "关闭" },
          document.documentElement.dataset.wallpaper ?? "auto",
          options.setWallpaper,
        ),
      ),
      row(
        icon("overview"),
        "任务范围",
        null,
        selectSetting(
          "任务范围",
          { recent: "近 3 天", all: "全部" },
          options.allDays ? "all" : "recent",
          (k) => options.setDays(k === "all"),
        ),
      ),
    ),
    h("h2", {}, "接入"),
    group(row(icon("layers"), "快速设置", "安装 Skill、配置密钥、检查运行方式", link("打开", "#setup"))),
    h("h2", {}, "本地服务"),
    group(
      row(
        icon("terminal"),
        "服务地址",
        location.origin,
        button("复制地址", () => copyText(location.origin), "btn sm", "copy"),
      ),
      row(
        icon("activity"),
        "实时并发",
        `满载时提速，限流时降速。单通道最多 ${fmtN(info.probeMax)}，全局最多 ${fmtN(info.globalMax)}。`,
        h("span", { class: "badge", dataset: { s: "running" } }, "自动"),
      ),
    ),
  );
}
tabs.onclick = (event) => {
  const tab = event.target.closest("button");
  if (tab && tab.dataset.page !== view?.name) location.hash = "settings/" + tab.dataset.page;
};
export function closeSettings() {
  if (!view) return;
  clearTimeout(view.timer);
  view.dispose?.();
  view = null;
  body.replaceChildren();
}
export function settingsPage(name, params, options) {
  if (![...tabs.children].some((tab) => tab.dataset.page === name)) name = "providers";
  const page = (view = { name, provider: params.get("provider") });
  for (const tab of tabs.children) tab.setAttribute("aria-pressed", String(name === tab.dataset.page));
  controls.replaceChildren();
  body.replaceChildren();
  body.dataset.page = name;
  const load = () =>
    name === "storage"
      ? storagePage(body, controls, () => page === view)
      : name === "run"
        ? runPage(page)
        : name === "agents"
          ? agentPage(page, options.guide)
          : name === "general"
            ? generalPage(page, options)
            : providerPage(page);
  load().catch((e) => {
    if (view === page)
      body.replaceChildren(
        h(
          "div",
          { class: "surface empty" },
          e.message,
          button("重试", () => settingsPage(name, params, options), "btn sm"),
        ),
      );
  });
}

const onlineModes = {
  review: ["单条后确认", "每个模型先运行 1 条，确认后继续。"],
  auto: ["单条后自动运行", "单条成功后自动全量运行，失败或过滤时暂停。"],
  paused: ["全部手动", "仅导入任务，运行前由你确认。"],
};
const batchModes = {
  manual: ["提交前确认", "确认后按分片提交。"],
  auto: ["自动提交", "导入后提交分片，远端任务可能持续计费。"],
};

async function runPage(page) {
  let policy = await request("/run");
  if (view !== page) return;
  const groups = new Map();
  const mixed = h("small", { class: "pref-note" });
  const choose = (field, modes, name) => {
    const box = h("section", { class: "surface mode-options", role: "group", "aria-label": name });
    for (const [key, [title, description]] of Object.entries(modes)) {
      const pick = button(
        h("span", { class: "pref-name" }, h("b", {}, title), h("small", {}, description)),
        async () => {
          if (policy[field] === key || page.saving) return;
          const batch = field === "batch";
          page.saving = true;
          try {
            if (
              key === "auto" &&
              !(await confirmAction(
                batch ? "自动提交原生 Batch" : "自动全量运行",
                (batch
                  ? "新任务将直接提交整片请求。暂停本地任务无法停止已提交的分片。"
                  : "每个模型单条成功后，将自动运行该模型的其余请求。") +
                  "\n可能产生费用，请先核对价格与预算。",
                "启用",
              ))
            )
              return;
            if (page !== view) return;
            policy = await request("/run", { ...policy, [field]: key });
            if (page === view) {
              sync();
              toast("已应用到新任务");
            }
          } finally {
            page.saving = false;
          }
        },
        "mode-pick",
      );
      pick.dataset.key = key;
      pick.append(h("i", {}, icon("check")));
      box.append(pick);
    }
    groups.set(field, box);
    return box;
  };
  function sync() {
    for (const [key, box] of groups)
      for (const pick of box.children)
        pick.setAttribute("aria-pressed", String(pick.dataset.key === policy[key]));
    mixed.textContent =
      policy.online === "auto" && policy.batch === "auto"
        ? "混合任务在单条通过后自动运行全部请求。"
        : "混合任务需确认后才能全量运行。";
  }
  body.replaceChildren(
    h("h2", {}, "实时请求"),
    choose("online", onlineModes, "实时请求"),
    h("h2", {}, "原生 Batch"),
    choose("batch", batchModes, "原生 Batch"),
    mixed,
    h("h2", {}, "通知"),
    notificationSettings(),
    h("small", { class: "pref-note" }, "适用于新提交的 prepare 和 prepare_task。提交时指定的策略优先。"),
  );
  sync();
}

// Keep first-run setup in the empty workspace. Users can submit from a
// separate Agent window without returning here or dismissing a modal.
export async function quickSetup(root, guide, preview = false) {
  const pane = h("section", { class: "setup-pane" });
  root.replaceChildren(pane);
  const paint = async () => {
    const [settings, skills, run] = await Promise.all([request(), request("/skills"), request("/run")]);
    if (!pane.isConnected) return;
    const ready = settings.providers.filter((p) => p.configured);
    const installed = skills.filter((s) => s.status === "installed" || s.status === "update");
    const step = (n, checked) =>
      h("span", { class: checked ? "setup-step ready" : "setup-step" }, checked ? icon("check") : n);
    const provider = h(
      "select",
      { class: "input", "aria-label": "选择平台" },
      settings.providers.map((p) => h("option", { value: p.id }, p.name)),
      h("option", { value: "" }, "自定义平台"),
    );
    if (ready.length) provider.value = ready[0].id;
    const edit = button(
      ready.length ? "管理" : "配置",
      async () => {
        await editProvider(provider.value || undefined);
        if (pane.isConnected) await paint();
      },
      "btn sm" + (ready.length ? "" : " primary"),
    );
    provider.onchange = () => {
      edit.textContent = ready.some((p) => p.id === provider.value) ? "管理" : "配置";
    };
    const client = h(
      "select",
      { class: "input", "aria-label": "选择 Agent" },
      skills.map((s) => h("option", { value: s.id }, s.name)),
    );
    if (installed.length) client.value = installed[0].id;
    const install = button(
      "安装",
      async () => {
        install.disabled = client.disabled = true;
        try {
          await installSkill(client.value);
          toast("已安装 Skill，请在 Agent 中打开新会话");
          await paint();
        } finally {
          client.disabled = false;
          syncInstall();
        }
      },
      "btn sm primary",
    );
    function syncInstall() {
      const skill = skills.find((s) => s.id === client.value);
      install.disabled = !["missing", "update"].includes(skill.status);
      install.textContent =
        { installed: "已安装", conflict: "同名冲突", update: "更新" }[skill.status] || "安装";
    }
    client.onchange = syncInstall;
    syncInstall();
    pane.replaceChildren(
      h(
        "div",
        { class: "setup-heading" },
        h("img", { src: "/mark.svg", width: 44, height: 44, alt: "" }),
        h("h2", {}, "快速设置"),
        preview && link("返回总览", "#overview"),
      ),
      group(
        row(
          step(1, installed.length),
          h("span", { class: "skill-title" }, "安装 Skill", previewButton()),
          installed.length ? "在新会话中使用 parallax" : "让 Agent 直接提交任务",
          h("div", { class: "setup-controls" }, client, install),
        ),
        row(
          step(2, ready.length),
          "配置 API Key",
          ready.length ? ready.length + " 个平台已配置" : "选择模型所在平台",
          h("div", { class: "setup-controls" }, provider, edit),
        ),
        row(
          step(3, true),
          "运行与通知",
          "实时 · " + onlineModes[run.online][0] + "　Batch · " + batchModes[run.batch][0],
          link("设置", "#settings/run"),
        ),
      ),
      h(
        "div",
        { class: "setup-foot" },
        h("small", {}, icon("activity"), "等待 Agent 或 Python 提交任务"),
        button("Python 接入", guide, "link", "terminal"),
      ),
    );
  };
  try {
    await paint();
  } catch (e) {
    pane.replaceChildren(h("p", {}, e.message), button("重试", paint, "btn sm"));
  }
}
