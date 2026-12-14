import { CONFIG } from "./config.js";
import {
  describeCommand,
  describeExceptions,
  describeWeekdays,
  formatApiTime,
  formatUntilDate,
  fromWireCommand,
  toApiDate,
  toExecCurlBlock,
} from "./builder.js";

const catalog = CONFIG.COMMANDS;

// A list row's commands as curl lines that can be pasted into a
// terminal on the home server. The row's top-right action cluster gets
// two icon buttons: one toggles the code block under the row's label,
// the other copies every line without opening the block. Rendered only
// when an exec base is configured (CONFIG.EXEC_BASE) and at least one
// command converts.
const iconSvg_ = (inner) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const CODE_ICON = iconSvg_(
  '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
);
const COPY_ICON = iconSvg_(
  '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
);
const CHECK_ICON = iconSvg_('<polyline points="20 6 9 17 4 12"/>');

function iconButton(svg, label) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "icon-btn";
  btn.innerHTML = svg;
  btn.title = label;
  btn.setAttribute("aria-label", label);
  return btn;
}

function appendExecCurl(container, actions, wires) {
  const text = toExecCurlBlock(wires, CONFIG.EXEC_BASE);
  if (!text) return;
  const block = document.createElement("div");
  block.className = "exec-block";
  block.hidden = true;
  const pre = document.createElement("pre");
  pre.className = "exec-pre";
  pre.textContent = text;
  block.appendChild(pre);
  container.appendChild(block);
  const toggle = iconButton(CODE_ICON, "curlを表示");
  toggle.setAttribute("aria-expanded", "false");
  toggle.addEventListener("click", () => {
    block.hidden = !block.hidden;
    toggle.classList.toggle("active", !block.hidden);
    toggle.title = block.hidden ? "curlを表示" : "curlを隠す";
    toggle.setAttribute("aria-label", toggle.title);
    toggle.setAttribute("aria-expanded", String(!block.hidden));
  });
  const copy = iconButton(COPY_ICON, "curlをコピー");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.innerHTML = CHECK_ICON;
      copy.classList.add("active");
      setTimeout(() => {
        copy.innerHTML = COPY_ICON;
        copy.classList.remove("active");
      }, 1600);
    } catch {
      // Clipboard unavailable: open the block and select it instead.
      if (block.hidden) toggle.click();
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  });
  actions.append(toggle, copy);
}

function buildAlarmRow(timeLabel, commands, suffixes = []) {
  const row = document.createElement("div");
  row.className = "alarm-row";
  const details = document.createElement("div");
  const time = document.createElement("div");
  time.className = "alarm-time";
  time.textContent = timeLabel;
  const cmds = document.createElement("div");
  cmds.className = "alarm-commands";
  const commandLabel = commands
    .map((c) => describeCommand(fromWireCommand(c), catalog))
    .join(" / ");
  cmds.textContent = suffixes.length
    ? `${commandLabel}（${suffixes.join("、")}）`
    : commandLabel;
  details.append(time, cmds);
  const actions = document.createElement("div");
  actions.className = "row-actions";
  appendExecCurl(details, actions, commands);
  row.append(details, actions);
  return { row, details, actions };
}

// The per-rule exception-date editor shown under a rule row: the
// current dates as removable chips, a date input to add more, and a
// save button that replaces the rule's dates in place
// (set_rule_exceptions) so the rule itself is not recreated.
function buildExceptionEditor(rule, saveExceptions) {
  const editor = document.createElement("div");
  editor.className = "exception-editor";
  editor.hidden = true;
  let editing = (Array.isArray(rule.exceptions) ? rule.exceptions : []).filter(
    (d) => typeof d === "string" && /^\d{8}$/.test(d),
  );
  const chips = document.createElement("span");
  const dateInput = document.createElement("input");
  dateInput.type = "date";
  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "theme-toggle";
  addBtn.textContent = "追加";
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "theme-toggle";
  saveBtn.textContent = "保存";
  const status = document.createElement("p");
  status.className = "meta";
  const renderChips = () => {
    chips.innerHTML = "";
    [...editing].sort().forEach((key) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "builder-tab active";
      chip.textContent = `${formatUntilDate(key)} ×`;
      chip.addEventListener("click", () => {
        editing = editing.filter((d) => d !== key);
        renderChips();
      });
      chips.appendChild(chip);
    });
  };
  addBtn.addEventListener("click", () => {
    const key = toApiDate(dateInput.value);
    if (!key) {
      status.textContent = "除外日の形式が不正です。";
      return;
    }
    if (!editing.includes(key)) editing.push(key);
    status.textContent = "";
    dateInput.value = "";
    renderChips();
  });
  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    try {
      await saveExceptions(rule.id, [...editing].sort());
    } catch (err) {
      status.textContent = `保存に失敗しました: ${err.message}`;
      saveBtn.disabled = false;
    }
  });
  const editRow = document.createElement("div");
  editRow.className = "field-row";
  const label = document.createElement("span");
  label.textContent = "除外日";
  editRow.append(label, dateInput, addBtn, chips);
  const saveRow = document.createElement("div");
  saveRow.className = "field-row";
  saveRow.append(saveBtn);
  editor.append(editRow, saveRow, status);
  renderChips();
  return editor;
}

function appendDeleteButton(actions, remove, onError) {
  const del = document.createElement("button");
  del.type = "button";
  del.className = "theme-toggle";
  del.textContent = "削除";
  del.addEventListener("click", async () => {
    del.disabled = true;
    try {
      await remove();
    } catch (err) {
      onError(err);
      del.disabled = false;
    }
  });
  actions.appendChild(del);
}

export function renderAlarms(container, alarms, { remove, onDeleteError }) {
  alarms.forEach((alarm) => {
    if (!alarm || typeof alarm !== "object") return;
    const commands = Array.isArray(alarm.commands) ? alarm.commands : [];
    const { row, actions } = buildAlarmRow(formatApiTime(alarm.time), commands);
    appendDeleteButton(actions, () => remove(alarm.time), onDeleteError);
    container.appendChild(row);
  });
}

export function renderRules(container, rules, { remove, onDeleteError, edit, saveExceptions }) {
  rules.forEach((rule) => {
    if (!rule || typeof rule !== "object") return;
    const commands = Array.isArray(rule.commands) ? rule.commands : [];
    const suffixes = [];
    if (rule.until) suffixes.push(`${formatUntilDate(rule.until)}まで`);
    const exceptionsText = describeExceptions(rule.exceptions);
    if (exceptionsText) suffixes.push(exceptionsText);
    const { row, details, actions } = buildAlarmRow(
      `${describeWeekdays(rule.weekdays)} ${rule.time}`,
      commands,
      suffixes,
    );
    appendDeleteButton(actions, () => remove(rule.id), onDeleteError);
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "theme-toggle";
    editBtn.textContent = "編集";
    editBtn.addEventListener("click", () => edit(rule));
    actions.appendChild(editBtn);
    const editor = buildExceptionEditor(rule, saveExceptions);
    const excBtn = document.createElement("button");
    excBtn.type = "button";
    excBtn.className = "theme-toggle";
    excBtn.textContent = "除外日";
    excBtn.addEventListener("click", () => {
      editor.hidden = !editor.hidden;
    });
    actions.appendChild(excBtn);
    details.appendChild(editor);
    container.appendChild(row);
  });
}
