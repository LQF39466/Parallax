import { lexer } from "./marked.js";
import { $, button, copyText, h } from "./ui.js";

// Only construct inert nodes. Render unknown syntax, inline HTML and URLs
// as text so reviewing a skill cannot run markup or fetch embedded assets.
function render(token) {
  const children = () => token.tokens?.map(render) ?? [token.text];
  switch (token.type) {
    case "space":
      return "";
    case "heading":
      return h("h" + token.depth, {}, children());
    case "paragraph":
      return h("p", {}, children());
    case "text":
      return token.tokens ? h("span", {}, children()) : token.text;
    case "em":
    case "strong":
    case "del":
    case "blockquote":
      return h(token.type, {}, children());
    case "br":
    case "hr":
      return h(token.type);
    case "codespan":
      return h("code", {}, token.text);
    case "code":
      return h("pre", {}, h("code", {}, token.text));
    case "list":
      return h(token.ordered ? "ol" : "ul", {}, token.items.map(render));
    case "list_item":
      return h("li", {}, children());
    case "table": {
      const row = (cells) =>
        h(
          "tr",
          {},
          cells.map((c) => h(c.header ? "th" : "td", {}, c.tokens.map(render))),
        );
      return h(
        "div",
        { class: "skill-table" },
        h("table", {}, h("thead", {}, row(token.header)), h("tbody", {}, token.rows.map(row))),
      );
    }
    default:
      return token.raw;
  }
}

function article(markdown) {
  const content = markdown.replace(/\n<!-- parallax:managed:sha256=[a-f0-9]{64} -->\n$/, "");
  const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const body = lexer(content.slice(header?.[0].length ?? 0)).map(render);
  return h(
    "article",
    { class: "skill-doc", tabIndex: 0, "aria-label": "Skill 正文" },
    header && h("pre", { class: "skill-meta" }, header[1]),
    body,
  );
}

export function preview({ filename, markdown, bytes }) {
  const dialog = $("skill-preview");
  const doc = article(markdown);
  const source = h(
    "pre",
    { class: "skill-source", tabIndex: 0, hidden: true, "aria-label": "Markdown 源码" },
    markdown,
  );
  const outline = h("nav", { "aria-label": "文档目录" });
  const headings = [doc.firstChild, ...doc.querySelectorAll("h2")].filter((e) => e.nodeType === 1);
  const links = headings.map((heading, i) =>
    button(
      i ? heading.textContent : "文档开头",
      () => {
        heading.scrollIntoView({ block: "start" });
        doc.focus({ preventScroll: true });
      },
      "skill-section",
    ),
  );
  outline.append(...links);
  const track = () => {
    const top = doc.getBoundingClientRect().top + 46;
    const end = doc.scrollHeight - doc.clientHeight - doc.scrollTop < 2;
    const pos = end
      ? links.length - 1
      : Math.max(
          0,
          headings.findLastIndex((el) => el.getBoundingClientRect().top <= top),
        );
    links.forEach((el, i) => el.setAttribute("aria-current", i === pos ? "location" : "false"));
  };
  doc.onscroll = track;
  const toggle = h(
    "div",
    { class: "segmented", role: "group", "aria-label": "预览方式" },
    ["阅读", "源码"].map((label, i) => button(label, () => show(i), "")),
  );
  function show(index) {
    doc.hidden = outline.hidden = !!index;
    source.hidden = !index;
    Array.from(toggle.children).forEach((b, i) => b.setAttribute("aria-pressed", String(i === index)));
    if (!index) track();
  }
  const close = button("", () => dialog.close(), "icon", "close");
  close.setAttribute("aria-label", "关闭");
  const copy = button("", () => copyText(markdown, "已复制源码"), "icon", "copy");
  copy.title = "复制源码";
  copy.setAttribute("aria-label", copy.title);
  dialog.replaceChildren(
    h(
      "header",
      { class: "modal-head" },
      h("h2", {}, filename, h("small", {}, (bytes / 1024).toFixed(1) + " KB")),
      toggle,
      copy,
      close,
    ),
    h("div", { class: "skill-pages" }, outline, doc, source),
  );
  dialog.showModal();
  show(0);
}
