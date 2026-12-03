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
    create: async (board) => remember(await request('/boards', 'POST', board)),
    save: async (board, graph, receipt) => remember(await request('/boards/' + encodeURIComponent(board.id), 'PUT',
      { revision: board.revision, graph, receipt })),
  };
}

