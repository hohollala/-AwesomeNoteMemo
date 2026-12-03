function workspaceNodeHistoryKey(id, child) {
  return JSON.stringify(child === undefined ? [id] : [id, child]);
}

function workspaceNodeHistory(graph, previous) {
  function nodesByKey(document) {
    const nodes = new Map();
    for (const node of document?.nodes ?? []) {
      nodes.set(workspaceNodeHistoryKey(node.id), node);
      for (const child of workspaceChildRecords(document, node)) {
        if (!child.reference) nodes.set(workspaceNodeHistoryKey(node.id, child.key), child.node);
      }
    }
    return nodes;
  }
  function fields(node) {
    return {
      이름: node.title ?? node.name,
      설명: node.description ?? '',
      해시태그: node.tags ?? [],
      배경색: node.color ?? '',
      Markdown: workspaceSavedMarkdown(node),
      첨부이미지: node.attachments ?? {},
      위치: [node.x ?? null, node.y ?? null],
      접힘: node.collapsed === true,
      '할 일': node.todos ?? [],
    };
  }
  const history = { ...previous?.nodeHistory };
  const before = nodesByKey(previous);
  const after = nodesByKey(graph);
  const at = new Date().toISOString();
  for (const key of before.keys()) {
    if (!after.has(key) && !history[key]) history[key] = { createdAt: null, entries: [] };
  }
  for (const [key, node] of after) {
    const old = before.get(key);
    if (!old) {
      history[key] ??= { createdAt: at, entries: [] };
      continue;
    }
    const from = fields(old);
    const to = fields(node);
    const changes = Object.keys(to).flatMap((field) => {
      if (JSON.stringify(from[field]) === JSON.stringify(to[field])) return [];
      if (field === '첨부이미지') return [{ field, before: Object.keys(from[field]).length, after: Object.keys(to[field]).length }];
      return [{ field, before: from[field], after: to[field] }];
    });
    if (changes.length) {
      const record = history[key];
      const entries = Array.isArray(record?.entries) ? record.entries : [];
      history[key] = { createdAt: record?.createdAt ?? null, entries: [...entries, { at, changes }] };
    }
  }
  return { ...graph, nodeHistory: history };
}

function createNodeMemoStore() {
  const legacyKey = 'nodememo.workspace.v1';
  const legacyOrigin = location.origin === 'http://127.0.0.1:8765';
  const api = (legacyOrigin ? 'http://127.0.0.1:8767' : location.origin) + '/api/workspace';
  let boards = [];
  let writeVersion = 0;
  let pendingRefresh = null;

  async function request(path, method = 'GET', data) {
    if (window.NodeMemoAndroid) {
      const result = JSON.parse(window.NodeMemoAndroid.transact(method, path,
        data === undefined ? '' : JSON.stringify(data)));
      if (!result.ok) throw new Error(result.error ?? 'SQLite에 저장할 수 없습니다.');
      return result.data;
    }
    let response;
    try {
      response = await fetch(api + path, {
        method, cache: 'no-store',
        ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
      });
    } catch {
      throw new Error('NodeMemo 저장 서비스에 연결할 수 없습니다. 앱 실행 상태를 확인해 주세요.');
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.error ?? 'SQLite 저장 서비스에 응답이 없습니다.');
    return result;
  }

  function remember(board) {
    const index = boards.findIndex(({ id }) => id === board.id);
    if (index < 0) boards.push(board);
    else boards[index] = board;
    writeVersion++;
    return board;
  }

  async function loadBoards() {
    while (true) {
      const version = writeVersion;
      const latest = await request('');
      if (!Array.isArray(latest)) throw new Error('보드 목록을 읽을 수 없습니다.');
      if (version !== writeVersion) continue;
      boards = latest;
      return;
    }
  }

  function refresh() {
    pendingRefresh ??= loadBoards().finally(() => { pendingRefresh = null; });
    return pendingRefresh;
  }

  async function initialize() {
    let legacy;
    if (legacyOrigin) {
      try {
        if (!sessionStorage.getItem('nodememo.sqlite.imported')) {
          const raw = localStorage.getItem(legacyKey);
          if (raw) legacy = JSON.parse(raw);
        }
      } catch {
        throw new Error('이전 브라우저 보드를 읽을 수 없습니다. 브라우저 데이터는 그대로 남아 있습니다.');
      }
    }
    if (legacy !== undefined) {
      boards = await request('/migrate', 'POST', legacy);
      try { sessionStorage.setItem('nodememo.sqlite.imported', '1'); } catch { /* Repeating migration is safe. */ }
    } else await refresh();
  }

  return {
    initialize, refresh, list: () => boards,
    appearance: () => request('/appearance'),
    saveAppearance: (theme) => request('/appearance', 'PUT', { theme }),
    reorder: async (before, after) => {
      await request('/order', 'PUT', { before, after });
      const ranks = new Map(after.map((id, index) => [id, index]));
      boards.sort((a, b) => (ranks.get(a.id) ?? after.length) - (ranks.get(b.id) ?? after.length));
      writeVersion++;
    },
    exportSqlite: (id) => request('/boards/' + encodeURIComponent(id) + '/sqlite'),
    importSqlite: async (file) => remember(await request('/import-sqlite', 'POST', { file })),
    remove: async (board) => {
      const { id } = await request('/boards/' + encodeURIComponent(board.id), 'DELETE', { revision: board.revision });
      boards = boards.filter((entry) => entry.id !== id);
      writeVersion++;
    },
    create: async (board, recordCreation = true) => remember(await request('/boards', 'POST', {
      ...board, graph: recordCreation ? workspaceNodeHistory(board.graph, null) : board.graph,
    })),
    save: async (board, graph, receipt) => remember(await request('/boards/' + encodeURIComponent(board.id), 'PUT',
      { revision: board.revision, graph: workspaceNodeHistory(graph, board.graph), receipt })),
  };
}

function workspaceTodos(node) {
  if (!Array.isArray(node?.todos)) return [];
  return node.todos.filter((todo) => typeof todo?.id === 'string' && typeof todo.title === 'string');
}

function workspaceLocalDate(date = new Date()) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
}
