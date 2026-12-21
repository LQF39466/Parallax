import { $, h, button, confirmAction, copyText, fmtN, icon, path, post, refresh, toast } from "./ui.js";

const menu = $("task-menu");
const route = (entry) => (entry.children ? "/api/tasks/" + encodeURIComponent(entry.id) : path(entry.id));

export const canPause = (j) =>
  j.state === "running" ||
  j.state === "preflight" ||
  j.single?.state === "pending" ||
  (j.single?.state === "running" && j.single.autoContinue);

export async function pauseEntry(entry) {
  await post(route(entry) + "/pause");
  toast("已暂停新请求，在途请求仍会返回");
}

const count = (label, value) =>
  h("div", {}, h("small", {}, label), h("strong", {}, fmtN(value), h("em", {}, "条")));

async function markComplete(entry) {
  const url = route(entry) + "/mark-complete";
  const page = location.hash;
  const parent = document.querySelector("dialog[open]");
  const { confirmation, name, jobs, succeeded, skipped, held } = await post(url);
  if (location.hash !== page || parent !== document.querySelector("dialog[open]")) return;
  const scope = entry.children ? fmtN(jobs) + " 个模型待完成" : entry.taskId && "仅此模型";
  const context = h(
    "div",
    { class: "authorization completion" },
    h(
      "div",
      { class: "auth-path" },
      h("b", {}, [entry.taskName, name].filter(Boolean).join(" · ")),
      scope && h("span", { class: "auth-tag" }, scope),
    ),
    h(
      "div",
      { class: "auth-stats" },
      count("已成功", succeeded),
      count("将跳过", skipped),
    ),
    h(
      "div",
      { class: "auth-note" },
      icon(skipped ? "attention" : "review"),
      h(
        "span",
        {},
        held > 0 && "跳过的请求中有 " + fmtN(held) + " 条异常。",
        "已有结果、异常记录和费用明细均保留。",
      ),
    ),
  );
  if (!(await confirmAction("标记为完成", context, "确认完成"))) return;
  if (location.hash !== page || parent !== document.querySelector("dialog[open]")) return;
  try {
    await post(url, { confirmation });
    toast(skipped ? "已完成，跳过 " + fmtN(skipped) + " 条" : "已标记为完成");
  } finally {
    refresh();
  }
}

export function completionOption(entry, dialog) {
  const members = entry.children || [entry];
  const blocked = members.some(canPause)
    ? "请先暂停运行"
    : members.some((j) => j.counts.running || j.single?.state === "running")
      ? "请等待在途请求结束"
      : entry.blocked;
  const option = button(
    "",
    () => {
      dialog.close();
      return markComplete(entry);
    },
    "option",
    "review",
  );
  option.append(h("span", {}, "标记为完成", blocked && h("small", {}, blocked)));
  option.disabled = !!blocked;
  return option;
}

// Use the same focus trap and light dismissal as the other dialogs, but
// anchor these actions to the pointer or the keyboard's current row.
export function showTaskMenu(entry, anchor, event) {
  const members = entry.children || [entry];
  const link = (entry.children ? "#task/" : "#job/") + encodeURIComponent(entry.id);
  const option = (label, symbol, fn) =>
    button(
      label,
      () => {
        menu.close();
        return fn();
      },
      "option",
      symbol,
    );
  menu.replaceChildren(h("small", { class: "ellipsis", title: entry.name }, entry.name));
  if (members.some(canPause))
    menu.append(option(entry.children ? "全部暂停" : "暂停", "pause", () => pauseEntry(entry)));
  if (members.some((j) => j.state !== "completed")) menu.append(completionOption(entry, menu));
  menu.append(option("复制任务链接", "copy", () => copyText(new URL(link, location.href).href)));
  const rect = anchor.getBoundingClientRect();
  const pointer = event && (event.clientX || event.clientY);
  const x = pointer ? event.clientX : rect.right;
  const y = pointer ? event.clientY : rect.bottom;
  menu.showModal();
  const left = Math.max(8, Math.min(pointer ? x : x - menu.offsetWidth, innerWidth - menu.offsetWidth - 8));
  const top = Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8));
  menu.style.left = left + "px";
  menu.style.top = top + "px";
  menu.style.transformOrigin = `${x - left}px ${y - top}px`;
}

menu.onkeydown = (event) => {
  if (event.key === "Escape") event.stopPropagation();
  if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
  event.preventDefault();
  const options = [...menu.querySelectorAll("button:enabled")];
  const index = options.indexOf(document.activeElement) + (event.key === "ArrowDown" ? 1 : -1);
  options[(index + options.length) % options.length].focus();
};
menu.oncontextmenu = (event) => {
  event.preventDefault();
  menu.close();
};
window.addEventListener("resize", () => menu.close());

export function bindTaskMenu(row, entry) {
  row.oncontextmenu = (event) => {
    if (event.shiftKey) return;
    event.preventDefault();
    showTaskMenu(entry, row, event);
  };
  row.onkeydown = (event) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      showTaskMenu(entry, row);
    }
  };
}
