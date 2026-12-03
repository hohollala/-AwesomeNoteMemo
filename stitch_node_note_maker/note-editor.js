function workspaceChildRecords(graph, parent) {
  if (!Array.isArray(parent.children)) return [];
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const identifiers = new Map();
  for (const entry of parent.children) {
    if (typeof entry === 'string' || typeof entry?.id === 'string') {
      const id = typeof entry === 'string' ? 'ref:' + entry : 'child:' + entry.id;
      identifiers.set(id, (identifiers.get(id) ?? 0) + 1);
    }
  }
  return parent.children.flatMap((entry, index) => {
    const reference = typeof entry === 'string';
    const node = reference ? nodes.get(entry) : entry;
    const title = node?.title ?? node?.name;
    if (typeof title !== 'string' || !title.trim() || node.id === parent.id) return [];
    const id = reference ? 'ref:' + entry : 'child:' + node.id;
    const key = identifiers.get(id) === 1 ? id : 'index:' + index;
    return [{ key, index, node, reference }];
  });
}

function workspaceUpdateParent(graph, parentId, update) {
  return { ...graph, nodes: graph.nodes.map((node) => node.id === parentId ? update(node) : node) };
}

function workspaceStatus(element, message, error = false) {
  element.textContent = message;
  element.classList.toggle('text-accent-rose', error);
}

const workspaceEmbeddedImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i;

function workspaceSavedMarkdown(node) {
  return typeof node.markdown === 'string' ? node.markdown : typeof node.body === 'string' ? node.body : '';
}

function workspaceAttachments(node) {
  return Object.fromEntries(Object.entries(node.attachments ?? {}).filter(([id, data]) =>
    /^[a-z\d-]+$/i.test(id) && typeof data === 'string' && workspaceEmbeddedImage.test(data)));
}

function workspacePortableMarkdown(markdown, attachments) {
  for (const [id, data] of Object.entries(attachments)) {
    markdown = markdown.replaceAll('](attachment:' + id + ')', '](' + data + ')');
  }
  return markdown;
}

function workspaceMarkdownRenderer() {
  const md = window.markdownit({ html: false });
  const baseValidateLink = md.validateLink.bind(md);
  md.validateLink = (url) => workspaceEmbeddedImage.test(url) || baseValidateLink(url);
  const imageRule = md.renderer.rules.image;
  md.renderer.rules.image = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    if (!workspaceEmbeddedImage.test(token.attrGet('src') ?? '')) {
      return md.utils.escapeHtml(md.renderer.renderInlineAsText(token.children, options, env));
    }
    return imageRule(tokens, index, options, env, renderer);
  };
  return (markdown, attachments) => md.render(workspacePortableMarkdown(markdown, attachments));
}

function workspaceNoteEditor(context) {
  const { root, board, parentId, childId, page, save, download } = context;
  const parent = board?.graph.nodes.find((node) => node.id === parentId);
  const record = parent && workspaceChildRecords(board.graph, parent).find(({ key }) => key === childId);
  const heading = root.querySelector('h1');
  const back = root.querySelector('#workspace-editor-back');
  const form = root.querySelector('form');
  const status = root.querySelector('#workspace-editor-status');
  back.href = parent ? page(2, parentId) : board ? page(1) : '../index.html';
  back.textContent = parent ? '← 2장으로 돌아가기' : board ? '← 1장으로 돌아가기' : '← 홈으로 돌아가기';
  if (!record) {
    heading.textContent = '편집할 노드를 찾을 수 없습니다.';
    workspaceStatus(status, '이전 화면에서 다시 선택해 주세요.', true);
    return;
  }
  form.hidden = false;
  root.querySelector('#workspace-editor-actions').hidden = false;
  const title = form.elements.title;
  const summary = form.elements.description;
  const editor = form.elements.markdown;
  const imageInput = root.querySelector('#workspace-image-file');
  const imageButton = root.querySelector('#workspace-image-button');
  const preview = root.querySelector('#workspace-markdown-preview');
  const renderMarkdown = workspaceMarkdownRenderer();
  const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
  let graph = board.graph;
  let attachments = workspaceAttachments(record.node);
  let pendingImages = 0;
  let dirty = false;
  const markClean = () => {
    dirty = false;
    document.title = title.value + ' · 3장 · ' + appName;
  };
  title.value = record.node.title ?? record.node.name;
  summary.value = typeof record.node.description === 'string' ? record.node.description : '';
  editor.value = workspaceSavedMarkdown(record.node);
  markClean();
  function usedAttachments() {
    return Object.fromEntries(Object.entries(attachments).filter(([id]) => editor.value.includes('](attachment:' + id + ')')));
  }
  function portableMarkdown() {
    return workspacePortableMarkdown(editor.value, usedAttachments());
  }
  function refresh() {
    preview.innerHTML = renderMarkdown(editor.value, usedAttachments());
  }
  function changed() {
    dirty = true;
    workspaceStatus(status, '저장되지 않은 변경 사항이 있습니다.');
    refresh();
  }
  form.addEventListener('input', changed);
  window.addEventListener('beforeunload', (event) => {
    if (!dirty && !pendingImages) return;
    event.preventDefault();
    event.returnValue = '';
  });
  function insert(text, start = editor.selectionStart, end = editor.selectionEnd) {
    editor.setRangeText(text, start, end, 'end');
    editor.focus();
    changed();
  }

  for (const button of root.querySelectorAll('[data-markdown]')) {
    button.addEventListener('click', () => {
      const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
      const snippets = {
        heading: '# ' + selected,
        bold: '**' + (selected || '굵게') + '**',
        list: '- ' + selected,
        code: '\n```\n' + selected + '\n```\n',
      };
      insert(snippets[button.dataset.markdown]);
    });
  }

  async function attach(file) {
    if (pendingImages) return;
    const selection = [editor.selectionStart, editor.selectionEnd];
    const original = editor.value;
    pendingImages++;
    try {
      if (!imageTypes.has(file.type) || file.size > 2 * 1024 * 1024) {
        throw new Error('PNG, JPEG, GIF, WebP 이미지를 2MB 이하로 추가해 주세요.');
      }
      const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
      const starts = (...signature) => signature.every((value, index) => bytes[index] === value);
      const valid = {
        'image/png': starts(137, 80, 78, 71, 13, 10, 26, 10),
        'image/jpeg': starts(255, 216, 255),
        'image/gif': starts(71, 73, 70, 56, 55, 97) || starts(71, 73, 70, 56, 57, 97),
        'image/webp': starts(82, 73, 70, 70) && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80,
      };
      if (!valid[file.type]) throw new Error('파일의 실제 이미지 형식이 일치하지 않습니다.');
      const image = await createImageBitmap(file);
      const pixels = image.width * image.height;
      image.close();
      if (pixels > 20_000_000) throw new Error('이미지 해상도는 2천만 픽셀 이하여야 합니다.');
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const id = crypto.randomUUID();
      attachments[id] = data;
      const snippet = '\n![첨부 이미지](attachment:' + id + ')\n';
      if (editor.value === original) insert(snippet, ...selection);
      else insert(snippet);
    } catch (error) {
      workspaceStatus(status, error.message || '이미지를 읽을 수 없습니다.', true);
    } finally {
      pendingImages--;
    }
  }

  imageButton.addEventListener('click', () => imageInput.click());
  imageInput.addEventListener('change', () => {
    if (imageInput.files[0]) attach(imageInput.files[0]);
    imageInput.value = '';
  });
  editor.addEventListener('paste', (event) => {
    const file = Array.from(event.clipboardData?.files ?? []).find((item) => item.type.startsWith('image/'));
    if (!file) return;
    event.preventDefault();
    attach(file);
  });
  root.querySelector('#workspace-export-markdown').addEventListener('click', () => {
    if (pendingImages) {
      workspaceStatus(status, '이미지 첨부가 끝난 뒤 다시 시도해 주세요.', true);
      return;
    }
    download(title.value.trim() || 'note', 'md', portableMarkdown(), 'text/markdown');
  });
  let saving = false;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving) return;
    if (!title.value.trim() || pendingImages) {
      workspaceStatus(status, pendingImages ? '이미지 첨부가 끝난 뒤 저장해 주세요.' : '노드 제목을 입력해 주세요.', true);
      return;
    }
    const update = (node) => ({
      ...node, title: title.value.trim(), description: summary.value.trim(),
      markdown: editor.value, attachments: usedAttachments(),
    });
    const next = record.reference
      ? workspaceUpdateParent(graph, record.node.id, update)
      : workspaceUpdateParent(graph, parentId, (node) => ({
        ...node, children: node.children.map((child, index) => index === record.index ? update(child) : child),
      }));
    saving = true;
    try {
      await save(graph, next);
      graph = next;
      attachments = usedAttachments();
      markClean();
      location.replace(back.href);
    } catch (error) {
      workspaceStatus(status, error.message, true);
    } finally {
      saving = false;
    }
  });
  refresh();
}

