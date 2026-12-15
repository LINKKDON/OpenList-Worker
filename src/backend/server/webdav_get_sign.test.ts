import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { Hono } from "hono"
import { webdavRouter } from "./webdav"
import { rawRouter } from "./raw"
import { saveDb } from "../internal/model/db"
import { verifyDownloadSign } from "../pkg/sign"

/**
 * Issue #175 回归测试：[BUG] 将 OpenList 以 WebDAV 挂载第三方，播放视频失败。
 *
 * 现象（issue 原文）：
 *   http request https://example.com/dav/r2/example.mp4 failure, status: 401
 *   response: sign verify failed
 *   目录浏览正常、文件也能列出来，一点播放就 401（Infuse / WebDAV 挂载）。
 *
 * 根因：WebDAV 的 GET/HEAD 只是把 getItem() 给的 rawUrl（`/api/p/<path>` 或
 * `/api/d/<path>`）302 出去，**从不补签名**。而 /d、/p 没有 Auth 中间件，是否
 * 放行只取决于 needDownloadSign：sign_all、link_expiration、存储级 enable_sign、
 * 密码 meta 任一命中就必须带 `?sign=`，否则直接 401 sign verify failed。
 * 该路径与 Issue #66（/fs/get 的 raw_url 缺签名）同源，当时只修了 /fs/get。
 */

const tmpRoots: string[] = []

/** 建一个临时目录并放入一个真实文件，挂成 Local 存储的根。 */
function makeLocalRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openlist-dav-sign-"))
  fs.writeFileSync(path.join(root, "a.mp4"), "fake-mp4-bytes")
  tmpRoots.push(root)
  return root
}

/**
 * 一般用户（role=0）+ 仅 WEBDAV_READ 权限 + base_path 受限，
 * 复刻 issue 里「创建一般用户，给予 WebDAV 读取权限」的场景。
 * 密码留空：webdavAuth 对空密码用户接受 `Basic base64("alice:")`。
 */
const dbWith = (
  root: string,
  settings: Array<{ key: string; value: string }> = [],
) => ({
  settings,
  users: [
    {
      id: 1,
      username: "alice",
      password: "",
      role: 0,
      permission: 1 << 8, // WEBDAV_READ
      base_path: "/local",
      disabled: false,
    },
    {
      id: 2,
      username: "guest",
      password: "",
      role: 1,
      permission: 0,
      base_path: "/",
      disabled: false,
    },
  ],
  storages: [
    {
      id: "s1",
      driver: "Local",
      mount_path: "/local",
      addition: JSON.stringify({ root_folder_path: root }),
      modified: "2026-01-01T00:00:00.000Z",
      disabled: false,
    },
  ],
  shares: [],
  metas: [],
})

const appOf = () => {
  const app = new Hono()
  app.route("/dav", webdavRouter)
  app.route("/api/p", rawRouter)
  app.route("/api/d", rawRouter)
  return app
}

const DAV_AUTH = {
  Authorization: `Basic ${Buffer.from("alice:").toString("base64")}`,
}

const signOf = (url: string) =>
  new URL(url, "http://localhost").searchParams.get("sign") || ""

test("WebDAV PROPFIND Depth: 0 只返回目录自身，Depth: 1 与默认请求列出直接子项", async () => {
  const root = makeLocalRoot()
  const dir = path.join(root, "read")
  fs.mkdirSync(path.join(dir, "FluentRead"), { recursive: true })
  fs.writeFileSync(path.join(dir, "backup.json"), "{}")
  await saveDb(dbWith(root), {})
  const app = appOf()
  const self = "/dav/read/"
  for (const depth of ["0", "1", undefined]) {
    const headers = new Headers(DAV_AUTH)
    if (depth) headers.set("Depth", depth)
    const res = await app.request(self, { method: "PROPFIND", headers })
    assert.equal(res.status, 207)
    const xml = await res.text()
    const hrefs = [...xml.matchAll(/<d:href>([^<]*)<\/d:href>/g)].map(
      (match) => match[1],
    )
    assert.equal(hrefs[0], self)
    assert.match(xml, /<d:resourcetype><d:collection\/><\/d:resourcetype>/)
    assert.deepEqual(
      hrefs.slice(1).sort(),
      depth === "0" ? [] : [self + "FluentRead/", self + "backup.json"],
    )
  }
})

test("WebDAV GET 在本次请求内直接返回文件内容，签名仍能通过验签（Issue #175）", async () => {
  const root = makeLocalRoot()
  await saveDb(dbWith(root, [{ key: "sign_all", value: "true" }]), {})

  const res = await appOf().request("/dav/a.mp4", { headers: DAV_AUTH })
  // 不跟随跳转的 WebDAV 客户端要求在这一次请求里直接拿到内容
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("Location"), null)
  // sign_all 打开时，没签名的转交会被 raw 端点判 401；拿到内容说明签名有效
  assert.equal(await res.text(), "fake-mp4-bytes")
})

test("WebDAV GET 透传 Range 请求头", async () => {
  const root = makeLocalRoot()
  await saveDb(dbWith(root, [{ key: "sign_all", value: "true" }]), {})

  const res = await appOf().request("/dav/a.mp4", {
    headers: { ...DAV_AUTH, Range: "bytes=0-3" },
  })
  assert.equal(res.status, 206)
  assert.equal(await res.text(), "fake")
})

test("WebDAV HEAD 同样直接返回，不再 302（播放器常用先探测再拉流）", async () => {
  const root = makeLocalRoot()
  await saveDb(dbWith(root, [{ key: "sign_all", value: "true" }]), {})

  const res = await appOf().request("/dav/a.mp4", {
    method: "HEAD",
    headers: DAV_AUTH,
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("Location"), null)
  await res.text()
})

test("不需要签名时同样直接返回内容", async () => {
  const root = makeLocalRoot()
  await saveDb(dbWith(root), {})

  const res = await appOf().request("/dav/a.mp4", { headers: DAV_AUTH })
  assert.equal(res.status, 200)
  assert.equal(await res.text(), "fake-mp4-bytes")
})

test("sign_all 下裸链接和被篡改的签名仍应 401（对照，证明上面的断言有效）", async () => {
  const root = makeLocalRoot()
  await saveDb(dbWith(root, [{ key: "sign_all", value: "true" }]), {})

  const app = appOf()
  for (const url of ["/api/d/local/a.mp4", "/api/d/local/a.mp4?sign=bad"]) {
    const hit = await app.request(url, { method: "GET" })
    assert.equal(hit.status, 401, url)
    await hit.text()
  }
})

test("cleanup", () => {
  for (const root of tmpRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {}
  }
})
