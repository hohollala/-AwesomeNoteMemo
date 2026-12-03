const appName = /^ko(?:-|$)/i.test(navigator.language) ? '어썸노드메모' : 'NodeMemo';

document.title = document.title.replace(/NodeMemo$/, () => appName);
for (const label of document.querySelectorAll('[data-app-name]')) {
  label.textContent = appName;
}
for (const link of document.querySelectorAll('[data-app-home]')) {
  link.setAttribute('aria-label', appName + ' 홈');
}
