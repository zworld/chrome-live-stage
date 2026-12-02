const dot = document.getElementById('dot');
const verEl = document.getElementById('ver');
const statusEl = document.getElementById('status');
const labelInput = document.getElementById('labelInput');
const btnSaveLabel = document.getElementById('btnSaveLabel');
const portInput = document.getElementById('portInput');
const btnAttach = document.getElementById('btnAttach');
const btnReconnect = document.getElementById('btnReconnect');

function refresh() {
  chrome.runtime.sendMessage({ type: 'popup_status' }, (res) => {
    if (!res) return;
    dot.classList.toggle('on', Boolean(res.connected));
    if (res.extVersion) verEl.textContent = `v${res.extVersion}`;
    const tag = res.customProfileLabel || res.profileEmail;
    const suffix = tag ? ` · ${tag}` : '';
    statusEl.textContent = res.lastStatus || (res.connected ? `已连接 Orca${suffix}` : '未连接');
    if (res.bridgePort) portInput.value = String(res.bridgePort);
    if (typeof res.customProfileLabel === 'string') labelInput.value = res.customProfileLabel;
  });
}

btnAttach.onclick = () => {
  chrome.runtime.sendMessage({ type: 'popup_attach_current' }, () => window.close());
};

btnSaveLabel.onclick = () => {
  chrome.runtime.sendMessage({ type: 'popup_set_profile_label', label: labelInput.value.trim() }, () => {
    btnSaveLabel.textContent = '已保存';
    setTimeout(() => {
      btnSaveLabel.textContent = '保存';
      refresh();
    }, 800);
  });
};

btnReconnect.onclick = () => {
  chrome.runtime.sendMessage({ type: 'popup_reconnect', port: Number(portInput.value) || 19222 }, () => {
    setTimeout(refresh, 500);
  });
};

refresh();
