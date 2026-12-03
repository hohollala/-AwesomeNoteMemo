(() => {
  const button = document.querySelector('#appearance-toggle');
  const icon = button.querySelector('[aria-hidden]');
  const status = document.querySelector('#appearance-status');
  const root = document.documentElement;
  const store = createNodeMemoStore();

  function apply(theme) {
    const light = theme === 'light';
    root.dataset.theme = light ? 'light' : 'dark';
    icon.textContent = light ? '🌛' : '🌞';
    const label = light ? '다크 모드로 전환' : '라이트 모드로 전환';
    button.setAttribute('aria-label', label);
    button.title = label;
  }

  button.addEventListener('click', async () => {
    const next = root.dataset.theme === 'light' ? 'dark' : 'light';
    status.textContent = '';
    button.disabled = true;
    try {
      apply((await store.saveAppearance(next)).theme);
    } catch {
      status.textContent = '테마 설정을 저장하지 못했습니다.';
    } finally {
      button.disabled = false;
    }
  });

  async function restore() {
    button.disabled = true;
    status.textContent = '';
    try {
      apply((await store.appearance()).theme);
    } catch {
      status.textContent = '테마 설정을 읽지 못했습니다.';
    } finally {
      button.disabled = false;
    }
  }

  restore();
  addEventListener('pageshow', (event) => {
    if (event.persisted) restore();
  });
})();
