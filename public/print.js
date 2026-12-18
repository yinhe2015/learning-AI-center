const query = new URLSearchParams(location.search);
const project = query.get('project');
const form = document.getElementById('print-form');
const feedback = document.getElementById('print-error');
const status = document.getElementById('print-status');
const endpoint = '/api/projects/' + project + '/print';

async function api(data) {
  const response = await fetch(endpoint, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '打印请求失败。');
  return result;
}

let requestId;
let lastFile;
form.addEventListener('submit', async event => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  feedback.textContent = '';
  status.textContent = '正在提交打印…';
  const file = form.elements.file.value;
  if (file !== lastFile) {
    requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    lastFile = file;
  }
  try {
    const { job } = await api({ file, requestId, confirm: true });
    status.textContent = '已提交到打印队列，任务号 ' + job + '。';
    form.hidden = true;
  } catch (error) {
    status.textContent = '';
    feedback.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

if (/^[a-f0-9-]{36}$/.test(project)) {
  try {
    const info = await api();
    document.getElementById('print-project').textContent = info.owner ? info.owner + ' · ' + info.name : info.name;
    form.elements.file.value = query.get('file')?.slice(0, 2048) || '';
    form.hidden = false;
  } catch (error) {
    feedback.textContent = error.message;
  }
} else {
  feedback.textContent = '请从工作台或项目预览打开打印页。';
}
