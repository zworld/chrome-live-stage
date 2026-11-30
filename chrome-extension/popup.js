const dot = document.getElementById('dot');
const statusEl = document.getElementById('status');
const portInput = document.getElementById('portInput');
const btnAttach = document.getElementById('btnAttach');
const btnReconnect = document.getElementById('btnReconnect');

function refresh() {
  chrome.runtime.sendMessage({ type: 'popup_status' }, (res) => {
    if (!res) return;
    dot.classList.toggle('on', Boolean(res.connected));
    statusEl.textContent = res.lastStatus || (res.connected ? '已连接 Orca' : '未连接');
    if (res.bridgePort) portInput.value = String(res.bridgePort);
  });
}

btnAttach.onclick = () => {
  chrome.runtime.sendMessage({ type: 'popup_attach_current' }, () => window.close());
};

btnReconnect.onclick = () => {
  chrome.runtime.sendMessage({ type: 'popup_reconnect', port: Number(portInput.value) || 19222 }, () => {
    setTimeout(refresh, 500);
  });
};

refresh();
