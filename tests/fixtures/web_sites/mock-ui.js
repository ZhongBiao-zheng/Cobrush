const byId = id => document.getElementById(id);
const main = document.querySelector('main');
const input = byId('prompt');
let mode = 'text';
const fresh = byId('fresh');
if (fresh) fresh.onclick = event => {
  event.preventDefault();
  mode = 'text'; byId('results').replaceChildren();
  if (byId('thumb')) byId('thumb').replaceChildren();
  if (byId('upload')) byId('upload').value = '';
};
if (byId('tools')) byId('tools').onclick = () => byId('imageMode').hidden = false;
byId('imageMode').onclick = () => { mode = 'image'; };
if (byId('upload')) byId('upload').onchange = () => {
  const count = byId('upload').files.length;
  setTimeout(() => {
    for (let i=0; i<count; i++) {
      const preview = new Image(); preview.alt = '附件预览'; preview.src = '/thumb.png'; byId('thumb').append(preview);
    }
  }, 400);
};
if (byId('videoMode')) byId('videoMode').onclick = () => { mode = 'video'; };
const send = byId('send');
input.oninput = () => {
  const empty = !(input.value || input.textContent);
  if (input.isContentEditable) send.hidden = empty;
  else send.disabled = empty;
};
input.oninput();
send.onclick = async () => {
  byId('halt').hidden = false;
  const article = document.createElement('article');
  article.setAttribute('aria-label','助手回复'); byId('results').append(article);
  const choose = document.createElement('button');
  choose.textContent = '选择第一个回复';
  const selected = new Promise(resolve => choose.onclick = () => {choose.remove(); resolve();});
  if (main.dataset.compare === 'true') {
    article.append(choose); await selected;
  }
  let reply = '本机回复';
  if (main.dataset.ws) {
    reply = await new Promise((resolve,reject) => {
      const ws = new WebSocket(main.dataset.ws), parts = [];
      ws.onmessage = event => parts.push(event.data);
      ws.onclose = () => resolve(parts.join('')); ws.onerror = reject;
    });
  } else await (await fetch(main.dataset.stream)).text();
  if (mode === 'text') article.textContent = byId('upload')?.files.length
    ? (byId('thumb').childElementCount ? '附件已就绪' : '提前发送') : reply;
  else if (mode === 'video') {
    if (sessionStorage.getItem('injectRisk')) {
      const risk = document.createElement('p'); risk.textContent = '操作太频繁'; article.append(risk);
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
    const clip = document.createElement('video'); clip.preload = 'auto'; clip.src = '/clip.mp4'; article.append(clip);
  } else {
    const preview = new Image(); preview.src = '/placeholder.png'; article.append(preview);
    byId('halt').hidden = true;
    await new Promise(resolve => setTimeout(resolve, 1050));
    preview.remove();
    for (let i=0; i<Number(main.dataset.count); i++) {
      const img = new Image(); img.src = '/final-'+i+'.png'; article.append(img);
    }
  }
  byId('halt').hidden = true;
};
