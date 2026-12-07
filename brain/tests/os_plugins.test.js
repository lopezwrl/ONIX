import assert from "node:assert/strict";
import test from "node:test";

import mediaControl from "../plugins/media_control.js";
import openApp from "../plugins/open_app.js";
import openFolder from "../plugins/open_folder.js";
import volume from "../plugins/volume.js";
import windowControl from "../plugins/window_control.js";

function makeFakeExec(responses = {}) {
  const calls = [];
  const execFn = (cmd, args, opts, cb) => {
    assert.equal(opts.shell, false, `Expected shell: false for ${cmd}`);
    calls.push({ cmd, args, opts });
    const handler = responses[cmd];
    if (typeof handler === "function") {
      return handler(args, opts, cb);
    }
    if (handler === "ENOENT") {
      const err = new Error(`spawn ${cmd} ENOENT`);
      err.code = "ENOENT";
      cb(err, "", "");
      return;
    }
    cb(null, typeof handler === "string" ? handler : "", "");
  };
  return { execFn, calls };
}

test("open_app supports darwin and linux with shell:false and friendly error", async () => {
  const macMock = makeFakeExec();
  const macRes = await openApp.execute(
    { app: "calculadora" },
    { platform: "darwin", execFile: macMock.execFn, config: {}, systemProfile: {} }
  );
  assert.equal(macRes.status, "ok");
  assert.equal(macMock.calls[0].cmd, "open");
  assert.deepEqual(macMock.calls[0].args, ["-a", "Calculator"]);

  const linMock = makeFakeExec({ firefox: "ENOENT" });
  const linRes = await openApp.execute(
    { app: "firefox" },
    { platform: "linux", execFile: linMock.execFn, config: {}, systemProfile: {} }
  );
  assert.equal(linRes.status, "error");
  assert.match(linRes.reply, /Linux/);
});

test("open_folder supports darwin and linux with friendly ENOENT message", async () => {
  const macMock = makeFakeExec();
  const macRes = await openFolder.execute(
    { folder: "documents" },
    { platform: "darwin", execFile: macMock.execFn, rootDir: "/tmp" }
  );
  assert.equal(macRes.status, "ok");
  assert.equal(macMock.calls[0].cmd, "open");

  const linMissing = makeFakeExec({ "xdg-open": "ENOENT" });
  const linRes = await openFolder.execute(
    { folder: "downloads" },
    { platform: "linux", execFile: linMissing.execFn, rootDir: "/tmp" }
  );
  assert.equal(linRes.status, "error");
  assert.match(linRes.reply, /xdg-open/);
});

test("media_control and volume support darwin and linux fallbacks", async () => {
  const linMedia = makeFakeExec({ playerctl: "ENOENT" });
  const mediaRes = await mediaControl.execute(
    { action: "next" },
    { platform: "linux", execFile: linMedia.execFn }
  );
  assert.equal(mediaRes.status, "ok");
  assert.deepEqual(
    linMedia.calls.map((c) => c.cmd),
    ["playerctl", "xdotool"]
  );

  const linVolMissing = makeFakeExec({ pactl: "ENOENT", amixer: "ENOENT" });
  const volErr = await volume.execute(
    { action: "up" },
    { platform: "linux", execFile: linVolMissing.execFn }
  );
  assert.equal(volErr.status, "error");
  assert.match(volErr.reply, /pactl|amixer/);

  const macVol = makeFakeExec();
  const macVolRes = await volume.execute(
    { action: "mute" },
    { platform: "darwin", execFile: macVol.execFn }
  );
  assert.equal(macVolRes.status, "ok");
  assert.equal(macVol.calls[0].cmd, "osascript");
});

test("window_control enforces self-protection on darwin and linux", async () => {
  const macGuard = makeFakeExec({ osascript: "iTerm2" });
  const macRes = await windowControl.execute(
    { action: "close_window" },
    { platform: "darwin", execFile: macGuard.execFn }
  );
  assert.equal(macRes.status, "ok");
  assert.match(macRes.reply, /própria janela/);
  assert.equal(macGuard.calls.length, 1);

  const linGuard = makeFakeExec({ xdotool: "Ônix - Assistente" });
  const linRes = await windowControl.execute(
    { action: "close_tab" },
    { platform: "linux", execFile: linGuard.execFn }
  );
  assert.equal(linRes.status, "ok");
  assert.match(linRes.reply, /própria janela/);

  const linMissing = makeFakeExec({ wmctrl: "ENOENT", xdotool: "ENOENT" });
  const linErr = await windowControl.execute(
    { action: "desktop" },
    { platform: "linux", execFile: linMissing.execFn }
  );
  assert.equal(linErr.status, "error");
  assert.match(linErr.reply, /xdotool|wmctrl/);
});
