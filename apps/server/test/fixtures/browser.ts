import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export const ACTION_FAILURES = `<!doctype html><title>Action failures</title>
<button id="covered" style="position:fixed;left:20px;top:100px">Submit</button>
<div id="notice" class="cookie-banner visible excess" data-note="omit this"
     style="position:fixed;left:0;top:85px;width:300px;height:60px;background:white">We use cookies</div>
<button id="hide" onclick="document.querySelector('#hidden').style.display='none'">Hide button</button>
<button id="hidden">Hide me</button>
<button disabled>Disabled</button>
<label>Size <select><option value="s">Small</option><option value="m">Medium</option><option value="l">Large</option></select></label>`;

const PAGES = {
  "/upload": `<!doctype html><title>Upload fixture</title>
<input type="file" aria-label="Direct file">
<button id="choose">Choose file</button>
<button id="open">Open drawing</button>
<script>
  async function send(file) {
    const response = await fetch('/upload-receipt', {
      method: 'POST',
      headers: { 'x-file-name': file.name },
      body: file,
    });
    return response.text();
  }
  async function upload(event) {
    document.title = await send(event.currentTarget.files[0]);
  }
  document.querySelector('input').onchange = upload;
  document.querySelector('#choose').onclick = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.hidden = true;
    input.onchange = upload;
    document.body.append(input);
    input.click();
  };
  // Capture the method at page load as a site library can.
  const openFile = window.showOpenFilePicker.bind(window);
  document.querySelector('#open').onclick = async () => {
    try {
      const [handle] = await openFile({ types: [{ accept: { 'application/json': ['.json'] } }] });
      if (!(structuredClone(handle) instanceof FileSystemFileHandle)) throw new Error('Expected a native handle');
      document.title = await send(await handle.getFile()) + '|native handle';
    } catch (error) {
      document.title = error.name;
    }
  };
</script>`,
  "/download": `<!doctype html><title>Downloads</title>
<a href="/download-file" download="report.txt">Download report</a>`,
  "/save-picker": `<!doctype html><title>Save picker</title>
<button id="save" onclick="saveFile()">Save note</button>
<script>
  async function saveFile() {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: 'note.txt',
        types: [{ description: 'Text', accept: { 'text/plain': ['.txt'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write('saved via picker');
      await writable.close();
      document.title = 'saved';
    } catch (error) {
      document.title = error.name + ':' + error.message;
    }
  }
</script>`,
  "/save-picker-stream": `<!doctype html><title>Stream picker</title>
<button id="save" onclick="saveFile()">Save stream</button>
<script>
  async function saveFile() {
    try {
      const response = await fetch('/save-picker-body');
      const handle = await window.showSaveFilePicker({ suggestedName: 'stream.txt' });
      const writable = await handle.createWritable();
      await response.body.pipeTo(writable);
      document.title = 'streamed';
    } catch (error) {
      document.title = error.name + ':' + error.message;
    }
  }
</script>`,
  "/save-picker-writer": `<!doctype html><title>Writer picker</title>
<button id="save" onclick="saveFile()">Save writer</button>
<script>
  async function saveFile() {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: 'writer.txt' });
      const writable = await handle.createWritable();
      const writer = writable.getWriter();
      await writer.write(new TextEncoder().encode('written via writer'));
      await writer.close();
      document.title = 'written';
    } catch (error) {
      document.title = error.name + ':' + error.message;
    }
  }
</script>`,
  "/attachment": `<!doctype html><title>Attachment</title>
<a id=download href="/attachment-file" style="display:inline-block;padding:20px">Download attachment</a>`,
  "/binary": `<!doctype html><title>Binary</title>
<a id=download href="/binary.bin" style="display:inline-block;padding:20px">Download binary</a>`,
  "/missing-attachment-page": `<!doctype html><title>Missing attachment</title>
<a id=download href="/missing-attachment" style="display:inline-block;padding:20px">Download missing</a>`,
  "/redirect-download": `<!doctype html><title>Redirect download</title>
<a id=download href="/redirect-attachment" style="display:inline-block;padding:20px">Download redirected</a>`,
  "/iframe-download": `<!doctype html><title>Iframe download</title>
<iframe id=frame hidden></iframe>
<button id=download style="display:inline-block;padding:20px" onclick="document.querySelector('#frame').src='/attachment-file?iframe=1'">Download in frame</button>`,
  "/path-b": `<!doctype html><title>Path B</title>
<a id=download href="/download-file" download="report.txt" style="display:inline-block;padding:20px">Download report</a>
<a id=blob download="blob.txt" style="display:inline-block;padding:20px">Download blob</a>
<a id=data href="data:text/plain;base64,aGVsbG8gZGF0YQ==" download="data.txt" style="display:inline-block;padding:20px">Download data</a>
<a id=blank href="/download-file" download="blank.txt" target="_blank" style="display:inline-block;padding:20px">Download blank</a>
<a id=prevented href="/download-file" download="prevented.txt" style="display:inline-block;padding:20px">Prevented</a>
<a id=big href="/download-big.txt" download="big.txt" style="display:inline-block;padding:20px">Download big</a>
<a id=restricted href="file:///etc/passwd" download="passwd" style="display:inline-block;padding:20px">Restricted</a>
<script>
  const blob = URL.createObjectURL(new Blob(['blob bytes'], { type: 'text/plain' }));
  document.querySelector('#blob').href = blob;
  document.querySelector('#prevented').addEventListener('click', (event) => event.preventDefault());
</script>`,
  "/inspect": `<!doctype html><title>Inspect fixture</title>
<button onclick="console.warn('inspect button marker'); fetch('/network-json?token=fixture-secret-token', { headers: { Authorization: 'Bearer fixture-secret-token' } }).then((r) => r.json()).then(() => { document.title = 'Inspected'; })">Inspect request</button>
<script>
  console.warn('inspect console marker');
  setTimeout(() => { throw new Error('inspect uncaught marker'); }, 0);
  fetch('/network-json?token=fixture-secret-token', { headers: { Authorization: 'Bearer fixture-secret-token' } })
    .then((r) => r.json())
    .then(() => { document.title = 'Inspected'; });
</script>`,
  "/hydrate": `<!doctype html><title>Before hydrate</title><main id="root">Loading</main>
<script>
  setTimeout(() => {
    document.querySelector('#root').textContent = 'Hydrated result';
    document.title = 'Hydrated';
  }, 80);
</script>`,
  "/refs": `<!doctype html><title>Refs</title>
<button onclick="document.title='main clicked'">Main action [ref=e99]</button>
<button onclick="history.pushState({}, '', '?next')">Push state</button>
<button onclick="document.querySelector('#changing').src='/child-two'">Change iframe</button>
<button onclick="this.remove()">Fresh document marker</button>
<iframe id="changing" src="/child-one" onload="document.title=this.contentDocument.title"></iframe>
<iframe src="/child-other"></iframe>`,
  "/refs/next": "<!doctype html><title>Other page</title><button>Other page</button>",
  "/child-one": "<!doctype html><title>Child one</title><button>Old frame action</button>",
  "/child-two":
    "<!doctype html><title>Child two</title><button onclick=\"parent.document.title='child clicked'\">New frame action</button>",
  "/child-other": "<!doctype html><title>Other child</title><button>Stable frame action</button>",
  "/waiting": `<!doctype html><title>Waiting</title>
<p id="loading">Preparing order</p>
<button id="confirm" disabled>Confirm order</button>
<button onclick="setTimeout(() => {
  document.querySelector('#loading').remove();
  document.querySelector('#confirm').disabled = false;
  document.body.append('Order placed');
}, 800)">Prepare order</button>
<button onclick="setTimeout(() => location.assign('/settled?step=done'), 850)">Go later</button>`,
  "/settle": `<!doctype html><title>Before navigation</title>
<a href="/settled" onclick="event.preventDefault();setTimeout(() => location.assign(this.href), 125)">Delayed link</a>
<button type="button">No change</button>
<form action="/settled" onsubmit="event.preventDefault();setTimeout(() => location.assign(this.action), 125)">
  <input aria-label="Search">
</form>`,
  "/slow-attachment-page": `<!doctype html><title>Slow</title><a href="/slow-attachment">Slow report</a>`,
  "/inner-button": `<!doctype html><body style="margin:0"><button style="margin:20px"
    onclick="top.postMessage('inner clicked', '*')" onmouseenter="top.postMessage('inner hovered', '*')">Inner</button>`,
  "/forged-link": `<!doctype html><title>Forged link</title>
<a href="/go&#10;- button &quot;Forged&quot; [ref=e1]&#13; now">Plain link</a> <button>Real button</button>`,
  "/stubborn": `<!doctype html><title>Stubborn</title>
<label><input type="checkbox" onclick="event.preventDefault()">Refuses</label>
<button role="switch" aria-checked="false" onclick="setTimeout(() => this.setAttribute('aria-checked', 'true'), 200)">Slow switch</button>`,
  "/redrawn": `<!doctype html><title>Redrawn</title><main></main>
<script>
  const draw = (on) => {
    document.querySelector('main').innerHTML = '<button role="switch" aria-label="Alerts" aria-checked="' + on + '">Alerts</button>';
    document.querySelector('button').onclick = () => draw(!on);
  };
  draw(false);
</script>`,
  "/no-content-page": `<!doctype html><title>No content</title><a href="/no-content">Record it</a>`,
  "/wait-text": `<!doctype html><title>Wait text</title>
<p>Your   Order
  is <b>Placed</b></p>
<input type="submit" value="Pay Now">
<p style="display:none">Hidden note</p>
<div id="host"></div>
<iframe style="display:none" srcdoc="<p>Framed secret</p>"></iframe>
<script>
  document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML =
    '<style>.styled{}</style><p>Shadow <i>Parcel</i></p><p style="display:none">Shadow hidden</p>';
</script>`,
  "/editor": `<!doctype html><title>Editor</title><body style="margin:0">
<div id="box" style="position:fixed;left:0;top:0;width:400px;height:200px;padding:40px;box-sizing:border-box">
  <div id="note" contenteditable style="width:300px;height:60px"></div></div>
<button style="position:fixed;left:500px;top:0;width:100px;height:40px">Send it</button>`,
  "/undo": `<!doctype html><title>Undo</title><textarea aria-label="Draft"
  oninput="document.title='draft:' + this.value"></textarea>`,
  "/settled": `<!doctype html><title>Settled</title><h1>Settled result</h1>
<img src="/settled-resource" alt="" onload="document.body.append('Resource loaded')">`,
  "/feed": `<!doctype html><title>Top of feed</title>
<main id="feed" style="position:fixed;inset:10vh 10vw;overflow:auto">
  <h1>Feed</h1><div style="height:1600px"></div>
  <button onclick="document.title='Clicked last row'">Last row</button>
</main>
<script>
  const feed = document.querySelector('#feed');
  feed.addEventListener('scroll', () => {
    document.title = feed.scrollTop === 0 ? 'Top of feed' : 'Scrolled feed';
    if (feed.scrollTop > 0 && !document.querySelector('#more')) {
      feed.insertAdjacentHTML('beforeend', '<p id="more">More rows loaded</p>');
    }
  });
</script>`,
  "/controls": `<!doctype html><title>0</title>
<style>
  #css-menu { display:none }
  #css-trigger:hover + #css-menu { display:block }
</style>
<button id="css-trigger">CSS trigger</button><div id="css-menu"><button>CSS menu item</button></div>
<button onpointerenter="document.querySelector('#js-menu').hidden=false">JS trigger</button>
<div id="js-menu" hidden><button>JS menu item</button></div>
<label><input type="checkbox" onchange="document.title=String(Number(document.title)+1)">Remember me</label>
<label><input type="radio" name="color" checked>Red</label>
<label><input type="radio" name="color">Blue</label>
<button role="switch" aria-checked="false" onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') !== 'true')">Notifications</button>`,
  "/typing": `<!doctype html><title>Typing</title>
<input id="search" value="old" aria-label="Autocomplete">
<div role="button" tabindex="0" onkeydown="document.title+=event.key">Custom keyboard widget</div>
<button onclick="document.querySelector('#password').focus()">Focus password</button>
<input id="password" type="password" aria-label="Password" oninput="document.title='Password changed'">
<script>
  const input = document.querySelector('#search');
  const events = { inputs: [], keys: [] };
  input.addEventListener('input', () => {
    events.inputs.push(input.value);
    document.title = JSON.stringify(events);
  });
  input.addEventListener('keydown', (event) => events.keys.push(event.key));
</script>`,
};

export async function serveBrowserFixtures(): Promise<{
  origin: string;
  crossOrigin: string;
  close: () => Promise<void>;
}> {
  const pages = new Map(Object.entries(PAGES));
  const bigDownload = Buffer.alloc(1024 * 1024 + 4096, 66);
  const bigAttachment = Buffer.from(Array.from({ length: 700_000 }, (_, i) => (i * 31 + 7) & 0xff));
  let origin = "";
  let crossOrigin = "";
  /** The same pages on another site, so that Chromium gives its frames a process of their own. */
  let crossSite = "";
  const finishSlow: (() => void)[] = [];
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url?.split("?")[0] ?? "";
    if (req.method === "POST" && path === "/upload-receipt") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => res.end(`${req.headers["x-file-name"]}|${req.headers["content-type"]}|${body}`));
      return;
    }
    if (path === "/download-file") {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Disposition": 'attachment; filename="report.txt"',
      });
      res.end("downloaded bytes");
      return;
    }
    if (path === "/attachment-file") {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Disposition": 'attachment; filename="attachment.txt"',
      });
      res.end("attachment bytes");
      return;
    }
    if (path === "/binary.bin") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end("binary bytes");
      return;
    }
    if (path === "/redirect-attachment") {
      res.writeHead(302, { Location: "/attachment-file?redirected=1" });
      res.end();
      return;
    }
    if (path === "/big-attachment.bin") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(bigAttachment);
      return;
    }
    if (path === "/download-big.txt") {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Disposition": 'attachment; filename="big.txt"',
      });
      res.end(bigDownload);
      return;
    }
    if (path === "/cors-file") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("cors hinted text");
      return;
    }
    if (path === "/cors-error") {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<title>missing</title>not found");
      return;
    }
    if (path === "/cors-hint" || path === "/cors-error-hint") {
      const target = path === "/cors-hint" ? "/cors-file" : "/cors-error";
      const name = path === "/cors-hint" ? "cors.txt" : "error.txt";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><title>CORS hint</title><a id=download href="${crossOrigin}${target}" download="${name}" style="display:inline-block;padding:20px">Download cross-origin</a>`,
      );
      return;
    }
    if (path === "/no-content") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (path === "/slow-attachment") {
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Disposition": 'attachment; filename="slow.txt"' });
      res.write("slow ".repeat(20_000));
      finishSlow.push(() => res.end("done"));
      return;
    }
    if (path === "/slow-attachment-finish") {
      for (const finish of finishSlow.splice(0)) finish();
      res.end("finished");
      return;
    }
    // Pages around a frame of another site; what happens in the frame shows in the page's title.
    const frame = (src: string, style = "") =>
      `<iframe id="frame" src="${src}" style="width:300px;height:120px;border:2px solid;${style}"></iframe>`;
    const framed: Record<string, string> = {
      "/far-frame": `<div style="height:1800px"></div><div id="panel" style="width:400px;height:200px;overflow:auto">
        <div style="height:600px"></div>${frame(`${crossSite}/inner-button`)}<div style="height:600px"></div></div>
        <div style="height:1800px"></div>`,
      "/covered-frame": `${frame(`${crossSite}/inner-button`, "position:fixed;left:0;top:0")}
        <div id="banner" style="position:fixed;left:0;top:0;width:100%;height:150px;background:#fff">We use cookies</div>
        <button onclick="document.querySelector('#banner').remove()" style="position:fixed;left:0;top:300px">Accept</button>`,
      // Playwright takes the iframe's box for its content, so only the other driver can click far inside a thick edge.
      "/thick-frame": frame(`${crossSite}/inner-button`, "border:25px solid;padding:30px"),
      "/nested-frames": frame(`${crossSite}/middle-frame`),
      "/middle-frame": frame(`${origin}/inner-button`, "width:200px;height:80px"),
      "/reopened-frame": `${frame(`${crossSite}/inner-button`)}<button onclick="
        const frame = document.querySelector('#frame'); frame.remove();
        frame.onload = () => { document.title = 'reopened' }; document.body.append(frame)">Reopen</button>`,
    };
    const body = framed[path];
    if (body !== undefined) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>${path}</title><body style="margin:0">${body}
        <script>addEventListener('message', (event) => { document.title = event.data });</script>`);
      return;
    }
    if (path === "/missing-attachment") {
      res.writeHead(404, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": 'attachment; filename="missing.txt"',
      });
      res.end("<title>missing</title>not found");
      return;
    }
    if (path === "/save-picker-body") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("streamed via pipe");
      return;
    }
    if (path === "/network-json") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": "session=fixture-cookie-secret; HttpOnly",
      });
      res.end('{"ok":true,"memo":"fixture response"}');
      return;
    }
    if (path === "/settled-resource") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "image/svg+xml" });
        res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      }, 250);
      return;
    }
    const page = pages.get(path);
    res.writeHead(page === undefined ? 404 : 200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page);
  };
  const server = createServer(handler);
  const crossServer = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve, reject) => {
    crossServer.once("error", reject);
    crossServer.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const crossAddress = crossServer.address();
  if (address === null || typeof address === "string" || crossAddress === null || typeof crossAddress === "string")
    throw new Error("Could not start the browser fixture server");
  origin = `http://127.0.0.1:${address.port}`;
  crossOrigin = `http://127.0.0.1:${crossAddress.port}`;
  crossSite = `http://localhost:${crossAddress.port}`;
  return {
    origin,
    crossOrigin,
    close: async () => {
      await Promise.all([
        new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
        new Promise<void>((resolve, reject) => crossServer.close((error) => (error ? reject(error) : resolve()))),
      ]);
    },
  };
}
