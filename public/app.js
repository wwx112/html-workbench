const $ = id => document.getElementById(id);
const sourceBox = $('source');
const visual = $('visual');
const runFrame = $('run');
const sourceHighlight = $('source-highlight');
const lineNumbers = $('line-numbers');
const modeButtons = [...document.querySelectorAll('[data-mode]')];
const deviceButtons = [...document.querySelectorAll('[data-device]')];
const openDialog = $('open-dialog');
const discardDialog = $('discard-dialog');
const settingsDialog = $('settings-dialog');
const elementTree = $('element-tree');
const elementRows = new Map();
const token = document.querySelector('meta[name="editor-token"]').content;
let documentFile;
let opening = false;
let rendered;
let treeRender;
let activeTreeRow;
let selected;
let sourceSelectionPreferred = false;
let propertyEdit;
let visualScroll;
let timer;
let previewVersion = 0;
let previewMode = 'visual';
let displayedSource;

let keySource;
let settingsBusy = false;

function showKeySettings() {
  const keyInput = $('settings-key');
  const states = {
    local: '已保存本地 Key。输入新 Key 可更换。',
    environment: '正在使用启动环境中的 Key。保存本地 Key 后将优先使用本地配置。',
    none: '尚未配置。Key 会加密保存在当前 Windows 用户账户下。'
  };
  $('settings-state').textContent = states[keySource] || '正在读取配置…';
  $('settings-clear').hidden = keySource !== 'local';
  $('settings-clear').disabled = settingsBusy;
  $('settings-close').disabled = settingsBusy;
  keyInput.disabled = settingsBusy;
  $('settings-save').disabled = settingsBusy || !keyInput.value.trim();
}

async function updateKeySettings(data, success) {
  settingsBusy = true;
  const feedback = $('settings-feedback');
  feedback.hidden = true;
  showKeySettings();
  try {
    ({ source: keySource } = await api('settings', data));
    $('settings-key').value = '';
    if (success) {
      feedback.textContent = success;
      feedback.classList.remove('error');
      feedback.hidden = false;
    }
  } catch (error) {
    $('settings-key').value = '';
    feedback.textContent = error.message;
    feedback.classList.add('error');
    feedback.hidden = false;
  } finally {
    settingsBusy = false;
    showKeySettings();
  }
}

function openSettings() {
  if (settingsDialog.open) return;
  keySource = undefined;
  settingsDialog.showModal();
  updateKeySettings({});
}

async function api(action, data = {}, signal) {
  const res = await fetch('/api/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Editor-Token': token },
    body: JSON.stringify({ revision: documentFile?.revision, ...data }),
    signal
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error);
  return result;
}

function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}

function attempt(action) {
  return async event => {
    try { await action(event); }
    catch (error) { status(error.message, true); }
  };
}

const dirty = doc => doc.source !== doc.saved;
const encodeSource = (doc, contents = doc.source) => doc.crlf ? contents.replaceAll('\n', '\r\n') : contents;

function syncControls() {
  const doc = documentFile;
  $('filename').textContent = doc?.name || '';
  $('file-tab').hidden = !doc;
  $('file-tab').title = doc?.path || '';
  $('dirty-indicator').hidden = !doc || !dirty(doc);
  $('undo').disabled = opening || !doc?.past.length;
  $('redo').disabled = opening || !doc?.future.length;
  $('save').disabled = opening || !doc || !dirty(doc) || doc.saving;
  $('copy').disabled = !doc;
  $('ai-open').disabled = opening || !doc || !doc.source.trim();
  $('ai-element').disabled = !selectedElement();
  $('pick').disabled = $('open-path').disabled = opening || Boolean(doc?.saving);
  for (const button of document.querySelectorAll('[data-open-dialog], #paste-path')) button.disabled = $('open-path').disabled;
  sourceBox.disabled = opening || !doc;
  syncSourceDisplay(doc?.source ?? '');
}

function syncEditorScroll() {
  sourceHighlight.scrollTop = lineNumbers.scrollTop = sourceBox.scrollTop;
  sourceHighlight.scrollLeft = sourceBox.scrollLeft;
}

function syncSourceDisplay(source) {
  if (source === displayedSource) return;
  displayedSource = source;
  const prism = globalThis.Prism;
  const highlight = prism?.languages.markup && source.length <= 100000 && Boolean(source);
  if (highlight) sourceHighlight.innerHTML = prism.highlight(source + '\n', prism.languages.markup, 'markup');
  else sourceHighlight.textContent = '';
  $('editor').classList.toggle('has-highlight', Boolean(highlight));
  const count = source.split('\n').length;
  lineNumbers.textContent = source ? Array.from({ length: count }, (_, index) => index + 1).join('\n') : '';
  syncEditorScroll();
}

function confirmDiscard() {
  return new Promise(resolve => {
    discardDialog.returnValue = '';
    discardDialog.addEventListener('close', () => resolve(discardDialog.returnValue === 'discard'), { once: true });
    discardDialog.showModal();
  });
}

function schedulePreview() {
  clearTimeout(timer);
  const version = ++previewVersion;
  timer = setTimeout(attempt(() => refreshPreview(version)), 160);
}

async function openDocument(action, filename) {
  if (opening || documentFile?.saving) return;
  if (documentFile && dirty(documentFile) && !(await confirmDiscard())) return;
  opening = true;
  $('open-error').hidden = true;
  syncControls();
  try {
    const { file } = await api(action, { path: filename });
    if (!file) return;
    const normalized = file.source.replace(/\r\n?/g, '\n');
    documentFile = {
      ...file, source: normalized, saved: normalized, past: [], future: [],
      crlf: file.source.includes('\r\n') && !/(?<!\r)\n|\r(?!\n)/.test(file.source)
    };
    sourceSelectionPreferred = false;
    rendered = null;
    visualScroll = null;
    showSelection(null);
    elementRows.clear();
    elementTree.replaceChildren();
    treeRender = null;
    visual.removeAttribute('srcdoc');
    runFrame.removeAttribute('src');
    sourceBox.value = normalized;
    sourceBox.scrollTop = 0;
    $('path').value = file.path;
    if (openDialog.open) openDialog.close();
    schedulePreview();
    status('已打开 ' + file.name);
  } catch (error) {
    if (!openDialog.open) throw error;
    $('open-error').textContent = error.message;
    $('open-error').hidden = false;
  } finally {
    opening = false;
    syncControls();
  }
}

function changeSource(next, { fromTyping = false, fromProperties = false } = {}) {
  const doc = documentFile;
  if (opening || !doc || next === doc.source) return;
  const now = Date.now();
  const editType = fromTyping ? 'source' : fromProperties ? 'properties' : null;
  if (!editType || doc.lastEdit?.type !== editType || now - doc.lastEdit.time > 650) {
    doc.past.push(doc.source);
    if (doc.past.length > 75) doc.past.shift();
  }
  doc.lastEdit = editType ? { type: editType, time: now } : null;
  doc.source = next;
  doc.future.length = 0;
  if (!fromTyping) sourceBox.value = next;
  if (!fromProperties) showSelection(null);
  syncControls();
  schedulePreview();
}

function undoRedo(undo) {
  const doc = documentFile;
  if (opening || !doc) return;
  const from = undo ? doc.past : doc.future;
  const to = undo ? doc.future : doc.past;
  if (!from.length) return;
  to.push(doc.source);
  doc.source = from.pop();
  doc.lastEdit = null;
  sourceBox.value = doc.source;
  showSelection(null);
  syncControls();
  schedulePreview();
}

async function saveSource() {
  const doc = documentFile;
  if (opening || !doc || !dirty(doc) || doc.saving) return;
  const snapshot = doc.source;
  doc.saving = true;
  syncControls();
  try {
    const result = await api('save', { source: encodeSource(doc, snapshot), hash: doc.hash });
    doc.hash = result.hash;
    doc.saved = snapshot;
    status('已保存 ' + doc.name);
  } finally {
    doc.saving = false;
    syncControls();
  }
}

function downloadCopy() {
  const doc = documentFile;
  if (!doc) return;
  const url = URL.createObjectURL(new Blob([(doc.bom ? '\ufeff' : '') + encodeSource(doc)], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = doc.name;
  link.click();
  status('已下载副本 ' + doc.name);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function updateView() {
  const preview = documentFile?.name;
  visual.hidden = !preview || previewMode !== 'visual';
  runFrame.hidden = !preview || previewMode !== 'run';
  $('preview-empty').hidden = Boolean(preview);
  $('layers').hidden = !preview || previewMode !== 'visual';
  $('ai-element').parentElement.hidden = Boolean(preview && previewMode === 'run');
  $('preview-name').textContent = preview ? '实时预览 · ' + preview : '';
  const width = $('device').value;
  document.querySelector('.viewport').classList.toggle('has-device', Boolean(preview && width));
  for (const button of deviceButtons) button.setAttribute('aria-pressed', String(button.dataset.device === width));
  for (const frame of [visual, runFrame]) frame.style.width = width ? width + 'px' : '100%';
}

async function refreshPreview(version) {
  updateView();
  if (!documentFile) return;
  const { source, revision } = documentFile;
  const result = await api('preview', { source });
  if (version !== previewVersion) return;
  rendered = { ...result, source, revision };
  if (previewMode === 'run') {
    runFrame.src = result.interactive + '?_editor=' + version;
  } else {
    try {
      visualScroll = { x: visual.contentWindow.scrollX, y: visual.contentWindow.scrollY };
    } catch { visualScroll = null; }
    visual.srcdoc = result.visual;
  }
}

function highlightTreeElement(id, reveal) {
  const row = elementRows.get(id);
  if (activeTreeRow !== row) {
    activeTreeRow?.removeAttribute('aria-current');
    row?.setAttribute('aria-current', 'true');
    activeTreeRow = row;
  }
  if (!row || !reveal) return;
  $('layers').open = true;
  const bounds = elementTree.getBoundingClientRect();
  const rowBounds = row.getBoundingClientRect();
  if (rowBounds.top < bounds.top || rowBounds.bottom > bounds.top + elementTree.clientHeight) {
    elementTree.scrollTop += rowBounds.top - bounds.top - (elementTree.clientHeight - rowBounds.height) / 2;
  }
  const inspector = elementTree.closest('.inspector-content');
  const visible = inspector.getBoundingClientRect();
  const position = row.getBoundingClientRect();
  if (position.top < visible.top) inspector.scrollTop += position.top - visible.top;
  else if (position.bottom > visible.bottom) inspector.scrollTop += position.bottom - visible.bottom + 6;
}

function syncSourceSelection() {
  if (document.activeElement !== sourceBox || previewMode !== 'visual' ||
      opening || !treeRender || treeRender !== rendered || documentFile.source !== rendered.source) return;
  const { selectionStart: start, selectionEnd: end } = sourceBox;
  let match;
  for (const element of rendered.elements) {
    if (element.start > start || element.end < end || element.end === start) continue;
    if (!match || element.end - element.start <= match.end - match.start) match = element;
  }
  if ((match?.id ?? null) !== selected || !activeTreeRow?.isConnected) showSelection(match?.id ?? null);
}

function showSelection(id, preserveFields = false) {
  if (!preserveFields) {
    if (propertyEdit && documentFile?.lastEdit?.type === 'properties') documentFile.lastEdit = null;
    propertyEdit = null;
  }
  selected = id;
  $('ai-element').disabled = !selectedElement();
  const element = id === null ? null : rendered?.elements[id];
  let doc;
  try { doc = visual.contentDocument; } catch {}
  const highlight = doc?.getElementById('html-workbench-highlight');
  const target = element && doc?.querySelector('[' + rendered.idAttribute + '="' + id + '"]');
  if (highlight) {
    highlight.hidden = !target;
    if (target) {
      const box = target.getBoundingClientRect();
      Object.assign(highlight.style, { left: box.left + 'px', top: box.top + 'px', width: box.width + 'px', height: box.height + 'px' });
      $('element-tag').textContent = '<' + element.tag + '>';
      $('selection-text').textContent = Math.round(box.width) + ' × ' + Math.round(box.height) + ' px';
    }
  }
  $('element-tag').hidden = !target;
  if (!target) $('selection-text').textContent = previewMode === 'run' && documentFile
    ? '运行预览中'
    : '在预览中点选元素，双击可编辑纯文本';
  $('properties').hidden = !target;
  $('structure').hidden = !target;
  $('box-metrics').hidden = !target;
  if (!target) return highlightTreeElement(null, false);
  const computed = visual.contentWindow.getComputedStyle(target);
  $('box-metrics').textContent = '内边距 ' + computed.padding + ' · 外边距 ' + computed.margin;
  if (preserveFields) return highlightTreeElement(id, false);
  $('text-field').hidden = element.text === null;
  $('text-value').value = element.text ?? '';
  $('link-field').hidden = element.tag !== 'a';
  $('link-value').value = element.attrs.href ?? '';
  $('image-field').hidden = element.tag !== 'img';
  $('image-value').value = element.attrs.src ?? '';
  $('style-value').value = element.attrs.style ?? '';
  for (const [id, value] of [['color', computed.color], ['background', computed.backgroundColor]]) {
    const channels = value.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
    $(id).value = channels ? '#' + channels.slice(1).map(part => Number(part).toString(16).padStart(2, '0')).join('') : '#000000';
  }
  $('size').value = '';
  $('padding').value = '';
  $('weight').value = target.style.fontWeight;
  const container = ['html', 'body'].includes(element.tag);
  for (const id of ['remove', 'duplicate', 'previous', 'next']) $(id).disabled = container;
  $('insert').textContent = element.tag === 'body' ? '插入到页面' : '插在后面';
  $('insert').disabled = element.tag === 'html';
  highlightTreeElement(id, true);
}

visual.addEventListener('load', () => {
  const doc = visual.contentDocument;
  if (!doc?.body || !rendered) return;
  if (visualScroll) visual.contentWindow.scrollTo(visualScroll.x, visualScroll.y);
  const highlight = doc.createElement('div');
  highlight.id = 'html-workbench-highlight';
  highlight.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #6681eb;background:#6681eb0c;box-sizing:border-box';
  doc.body.append(highlight);
  const depths = [];
  const rows = document.createDocumentFragment();
  elementRows.clear();
  for (const element of rendered.elements) {
    const button = document.createElement('button');
    const depth = element.parent === null ? 0 : (depths[element.parent] ?? 0) + 1;
    depths[element.id] = depth;
    button.dataset.id = element.id;
    button.style.paddingLeft = Math.min(depth, 7) * 8 + 8 + 'px';
    const firstClass = element.attrs.class?.trim().split(/\s+/, 1)[0];
    button.textContent = element.tag + (element.attrs.id ? '#' + element.attrs.id : firstClass ? '.' + firstClass : '');
    elementRows.set(element.id, button);
    rows.append(button);
  }
  elementTree.replaceChildren(rows);
  treeRender = rendered;
  showSelection(selected, Boolean(propertyEdit));
  if (propertyEdit && $('layers').open) highlightTreeElement(selected, true);
  syncSourceSelection();
  doc.addEventListener('click', event => {
    if (event.target.closest?.('[data-inline-editing]')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const target = event.target.closest?.('[' + rendered.idAttribute + ']');
    if (!target || documentFile.source !== rendered.source) return;
    sourceSelectionPreferred = false;
    showSelection(Number(target.getAttribute(rendered.idAttribute)));
  }, true);
  doc.addEventListener('dblclick', attempt(event => {
    if (opening || event.target.closest?.('[data-inline-editing]')) return;
    const target = event.target.closest?.('[' + rendered.idAttribute + ']');
    if (!target) return;
    const id = Number(target.getAttribute(rendered.idAttribute));
    showSelection(id);
    const element = currentElement();
    if (element.text === null || /^(?:textarea|option|title|svg|text)$/.test(element.tag)) return;
    event.preventDefault();
    const previous = target.getAttribute('contenteditable');
    target.setAttribute('contenteditable', 'plaintext-only');
    target.setAttribute('data-inline-editing', '');
    target.focus();
    const range = doc.createRange();
    range.selectNodeContents(target);
    doc.getSelection().removeAllRanges();
    doc.getSelection().addRange(range);
    let discard = false;
    target.addEventListener('keydown', event => {
      if (!['Enter', 'Escape'].includes(event.key)) return;
      event.preventDefault();
      discard = event.key === 'Escape';
      target.blur();
    });
    target.addEventListener('blur', attempt(() => {
      const value = target.innerText.replace(/\r\n?/g, '\n');
      target.removeAttribute('data-inline-editing');
      if (previous === null) target.removeAttribute('contenteditable');
      else target.setAttribute('contenteditable', previous);
      if (discard || opening || documentFile.revision !== rendered?.revision || documentFile.source !== rendered.source) {
        target.textContent = element.text;
        return;
      }
      showSelection(id);
      $('text-value').value = value;
      applyProperties();
    }), { once: true });
  }), true);
  doc.addEventListener('submit', event => event.preventDefault(), true);
  doc.addEventListener('dragstart', event => event.preventDefault(), true);
  visual.contentWindow.addEventListener('resize', () => showSelection(selected, true));
  doc.addEventListener('scroll', () => {
    if (selected === null) return;
    const target = doc.querySelector('[' + rendered.idAttribute + '="' + selected + '"]');
    if (!target) return;
    const box = target.getBoundingClientRect();
    Object.assign(highlight.style, { left: box.left + 'px', top: box.top + 'px' });
  }, true);
});

function selectedElement() {
  if (opening || !documentFile || rendered?.revision !== documentFile.revision || rendered.source !== documentFile.source) return;
  return rendered.elements[selected];
}

elementTree.addEventListener('click', event => {
  const button = event.target.closest('button[data-id]');
  if (!button || opening || treeRender !== rendered || documentFile?.source !== rendered.source) return;
  const id = Number(button.dataset.id);
  sourceSelectionPreferred = false;
  visual.contentDocument?.querySelector('[' + rendered.idAttribute + '="' + id + '"]')?.scrollIntoView({ block: 'nearest' });
  showSelection(id);
});

function currentElement() {
  const element = selectedElement();
  if (!element) throw new Error('预览正在更新，请重新点选元素。');
  return element;
}

const escapeHtml = value => value.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);

function applyProperties() {
  if (!propertyEdit) propertyEdit = { element: currentElement(), original: documentFile.source };
  const { element, original } = propertyEdit;
  const patches = [];
  function setAttribute(name, value) {
    if ((element.attrs[name] ?? '') === value) return;
    const loc = element.attrLocations[name];
    const replacement = name + '="' + escapeHtml(value) + '"';
    if (loc) patches.push([loc.startOffset, loc.endOffset, replacement]);
    else {
      const offset = element.start + 1 + element.tag.length;
      patches.push([offset, offset, ' ' + replacement]);
    }
  }
  if (element.text !== null && $('text-value').value !== element.text) {
    patches.push([element.startTagEnd, element.endTagStart, escapeHtml($('text-value').value)]);
  }
  if (element.tag === 'a') setAttribute('href', $('link-value').value);
  if (element.tag === 'img') setAttribute('src', $('image-value').value);
  setAttribute('style', $('style-value').value);
  const updated = patches.sort((a, b) => b[0] - a[0]).reduce((text, [start, end, patch]) =>
    text.slice(0, start) + patch + text.slice(end), original);
  if (updated !== documentFile.source) {
    changeSource(updated, { fromProperties: true });
    status('元素修改已同步到源码');
  }
}

function styleControl(id, key, unit = '') {
  $(id).addEventListener('input', attempt(() => {
    if (!$(id).checkValidity()) return;
    const inline = document.createElement('div').style;
    inline.cssText = $('style-value').value;
    if ($(id).value) inline.setProperty(key, $(id).value + unit);
    else inline.removeProperty(key);
    $('style-value').value = inline.cssText;
    applyProperties();
  }));
}

function changeStructure(action) {
  const elem = currentElement();
  const text = documentFile.source;
  const chunk = text.slice(elem.start, elem.end);
  let output;
  if (action === 'insert') {
    const kind = $('insert-kind').value;
    const label = $('insert-kind').selectedOptions[0].textContent;
    const insertAt = elem.tag === 'body' ? (elem.endTagStart ?? elem.end) : elem.end;
    const markup = '<' + kind + (kind === 'a' ? ' href="#"' : '') + '>新' + label + '</' + kind + '>';
    output = text.slice(0, insertAt) + '\n' + markup + text.slice(insertAt);
  } else if (action === 'remove') {
    output = text.slice(0, elem.start) + text.slice(elem.end);
  } else if (action === 'duplicate') {
    output = text.slice(0, elem.end) + '\n' + chunk + text.slice(elem.end);
  } else {
    const siblings = rendered.elements.filter(item => item.parent === elem.parent).sort((a, b) => a.start - b.start);
    const index = siblings.indexOf(elem);
    const other = siblings[index + (action === 'previous' ? -1 : 1)];
    if (!other) return status('当前方向没有同级元素');
    const [first, second] = elem.start < other.start ? [elem, other] : [other, elem];
    if (first.end > second.start) return status('当前元素无法按源码顺序移动', true);
    output = text.slice(0, first.start) + text.slice(second.start, second.end)
      + text.slice(first.end, second.start) + text.slice(first.start, first.end) + text.slice(second.end);
  }
  changeSource(output);
}

const aiDialog = $('ai-dialog');
let aiSnapshot;
let aiProposal;
let aiRequest;

function aiStatus(message, error = false, waiting = false) {
  $('ai-status').textContent = message;
  $('ai-status').hidden = !message;
  $('ai-status').classList.toggle('error', error);
  $('ai-status').classList.toggle('waiting', waiting);
  $('ai-generate').textContent = error ? '重试' : '发送给 DeepSeek';
}

function updateAiScope() {
  const { source, ranges } = aiSnapshot;
  const { start, end } = ranges[$('ai-scope').value];
  $('ai-original').value = source.slice(start, end);
  $('ai-result').value = '';
  $('ai-apply').disabled = true;
  aiProposal = null;
  aiStatus('');
}

function openAi(elementOnly = false) {
  const { source, revision } = documentFile;
  const { selectionStart: start, selectionEnd: end } = sourceBox;
  const element = elementOnly ? currentElement() : selectedElement();
  const ranges = { document: { start: 0, end: source.length } };
  if (source.slice(start, end).trim()) ranges.selection = { start, end };
  if (element) ranges.element = { start: element.start, end: element.end };
  aiSnapshot = { source, revision, ranges };
  for (const option of $('ai-scope').options) option.disabled = !ranges[option.value];
  $('ai-scope').value = elementOnly || (ranges.element && !sourceSelectionPreferred)
    ? 'element' : ranges.selection ? 'selection' : ranges.element ? 'element' : 'document';
  updateAiScope();
  aiDialog.showModal();
  $('ai-instruction').focus();
}

$('ai-open').addEventListener('click', () => openAi());
$('ai-element').addEventListener('click', attempt(() => openAi(true)));
$('ai-close').addEventListener('click', () => aiDialog.close());
aiDialog.addEventListener('close', () => {
  aiRequest?.abort();
  aiRequest = null;
  $('ai-scope').disabled = $('ai-generate').disabled = false;
});
$('ai-scope').addEventListener('change', updateAiScope);
$('ai-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (aiRequest) return;
  const instruction = $('ai-instruction').value.trim();
  if (!instruction) return aiStatus('请输入修改要求。', true);
  const snapshot = aiSnapshot;
  if (snapshot.revision !== documentFile.revision || snapshot.source !== documentFile.source) {
    return aiStatus('当前源码已变化，请关闭窗口后重新发起。', true);
  }
  const scope = $('ai-scope').value;
  const { start, end } = snapshot.ranges[scope];
  const code = snapshot.source.slice(start, end);
  const request = new AbortController();
  aiRequest = request;
  updateAiScope();
  $('ai-generate').disabled = $('ai-scope').disabled = true;
  aiStatus('正在等待 DeepSeek 返回建议…', false, true);
  try {
    const result = await api('ai-edit', {
      code, instruction, scope: scope === 'document' ? 'document' : 'selection',
      model: $('ai-model').value
    }, request.signal);
    if (request.signal.aborted || !aiDialog.open) return;
    const replacement = result.code.replace(/\r\n?/g, '\n');
    $('ai-result').value = replacement;
    if (replacement === code) return aiStatus('模型返回的代码和发送的代码相同。');
    aiProposal = { start, end, replacement };
    $('ai-apply').disabled = false;
    aiStatus(replacement ? '请审阅建议代码，确认后应用。' : '模型建议删除所选代码，确认后应用。');
  } catch (error) {
    if (!request.signal.aborted) aiStatus(error.message, true);
  } finally {
    if (aiRequest === request) {
      aiRequest = null;
      $('ai-generate').disabled = $('ai-scope').disabled = false;
    }
  }
});

$('ai-apply').addEventListener('click', () => {
  if (!aiProposal) return;
  const { source, revision } = aiSnapshot;
  if (documentFile.revision !== revision || documentFile.source !== source) {
    return aiStatus('源码已变化，请关闭窗口后重新发起。', true);
  }
  const { start, end, replacement } = aiProposal;
  changeSource(source.slice(0, start) + replacement + source.slice(end));
  aiDialog.close();
  sourceBox.setSelectionRange(start, start + replacement.length);
  if (!document.querySelector('main').classList.contains('expanded')) sourceBox.focus();
  status('已应用 DeepSeek 建议，可以撤销或保存原文件');
});

$('settings-open').addEventListener('click', openSettings);
$('ai-settings').addEventListener('click', openSettings);
$('settings-close').addEventListener('click', () => settingsDialog.close());
settingsDialog.addEventListener('cancel', event => { if (settingsBusy) event.preventDefault(); });
settingsDialog.addEventListener('close', () => { $('settings-key').value = ''; });
$('settings-key').addEventListener('input', showKeySettings);
$('settings-form').addEventListener('submit', event => {
  event.preventDefault();
  const deepSeekKey = $('settings-key').value.trim();
  if (!settingsBusy && deepSeekKey) updateKeySettings({ deepSeekKey }, '设置已保存');
});
$('settings-clear').addEventListener('click', () => {
  if (!settingsBusy) updateKeySettings({ deepSeekKey: null }, '本地 Key 已清除');
});

for (const id of ['insert', 'remove', 'duplicate', 'previous', 'next']) $(id).addEventListener('click', attempt(() => changeStructure(id)));
$('locate').addEventListener('click', attempt(() => {
  const element = currentElement();
  if (document.querySelector('main').classList.contains('expanded')) $('layout').click();
  sourceBox.focus();
  sourceBox.setSelectionRange(element.start, element.end);
  const lines = sourceBox.value.slice(0, element.start).split('\n').length;
  sourceBox.scrollTop = Math.max(0, (lines - 4) * parseFloat(getComputedStyle(sourceBox).lineHeight));
}));
$('properties').addEventListener('submit', event => event.preventDefault());
for (const id of ['text-value', 'link-value', 'image-value', 'style-value']) {
  $(id).addEventListener('input', attempt(applyProperties));
}
styleControl('color', 'color');
styleControl('background', 'background-color');
styleControl('size', 'font-size', 'px');
styleControl('padding', 'padding', 'px');
styleControl('weight', 'font-weight');
sourceBox.addEventListener('input', () => changeSource(sourceBox.value, { fromTyping: true }));
sourceBox.addEventListener('scroll', syncEditorScroll);
sourceBox.addEventListener('select', () => {
  if (document.activeElement === sourceBox) sourceSelectionPreferred = true;
  syncSourceSelection();
});
sourceBox.addEventListener('selectionchange', syncSourceSelection);
$('pick').addEventListener('click', attempt(() => openDocument('picker')));
for (const button of document.querySelectorAll('[data-open-dialog], #paste-path')) {
  button.addEventListener('click', () => {
    $('open-error').hidden = true;
    openDialog.showModal();
    $('path').focus();
    $('path').select();
  });
}
for (const button of document.querySelectorAll('[data-close-dialog]')) {
  button.addEventListener('click', () => openDialog.close());
}
$('path-form').addEventListener('submit', attempt(event => {
  event.preventDefault();
  const filename = $('path').value.trim().replace(/^"(.*)"$/, '$1');
  if (filename) return openDocument('open', filename);
}));
$('save').addEventListener('click', attempt(saveSource));
$('copy').addEventListener('click', downloadCopy);
$('undo').addEventListener('click', () => undoRedo(true));
$('redo').addEventListener('click', () => undoRedo(false));
for (const button of modeButtons) {
  button.addEventListener('click', () => {
    if (previewMode === button.dataset.mode) return;
    previewMode = button.dataset.mode;
    for (const mode of modeButtons) mode.setAttribute('aria-pressed', String(mode === button));
    showSelection(null);
    updateView();
    schedulePreview();
  });
}
for (const button of deviceButtons) {
  button.addEventListener('click', () => {
    $('device').value = $('device').value === button.dataset.device ? '' : button.dataset.device;
    updateView();
    showSelection(null);
  });
}
$('device').addEventListener('change', () => { updateView(); showSelection(null); });
$('layout').addEventListener('click', () => {
  const expanded = document.querySelector('main').classList.toggle('expanded');
  const label = expanded ? '展开源码' : '折叠源码';
  $('layout').setAttribute('aria-label', label);
  $('layout').title = label;
  $('layout').setAttribute('aria-expanded', String(!expanded));
  $('layout').querySelector('img').src = '/icons/caret-' + (expanded ? 'right' : 'left') + '.svg';
  requestAnimationFrame(() => showSelection(selected, true));
});
window.addEventListener('beforeunload', event => {
  if (documentFile && dirty(documentFile)) event.preventDefault();
});
document.addEventListener('keydown', attempt(event => {
  if (aiDialog.open || settingsDialog.open || !(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  if (key === 's') { event.preventDefault(); return saveSource(); }
  if (event.target.closest('input, textarea:not(#source)')) return;
  if (key === 'z' || key === 'y') { event.preventDefault(); undoRedo(key === 'z' && !event.shiftKey); }
}));
syncControls();
await attempt(() => openDocument('current'))();
