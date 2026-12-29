import { afterEach, describe, expect, it } from "vitest";
import { makeHarness, seedAccounts, type Harness } from "./helpers";
import { makeApi, fixtureMedia, type ApiRig } from "./apiHelpers";
import { museWillDeliverLater } from "../src/main/adapter/muse/selectors";
import type { FakeGwConfig, FakeReply } from "../src/main/adapter/fakeGateway";

// Muse often ends its turn with "I'll attach it when it's ready" while the video is still being made (live 29/12: three
// of three such jobs were given up after 30 s with "Muse không trả về tệp nào").
let h: Harness;
let rig: ApiRig;
afterEach(async () => { await rig?.close(); h?.close(); });

const PROMISE = "Got it — I'm editing your uploaded video.\n\nI'll send the finished MP4 here as soon as it's ready.";
const REFUSED_LATER = "Sent through again. I’ll post the MP4 here when this attempt completes.\n\nSame result on this attempt, I’m sorry — video generation isn’t available for this account in its country or region, so no MP4 was produced.";
const mp4 = (seed: number) => ({ name: "clip.mp4", mime: "video/mp4", bytes: fixtureMedia("video", seed) });

async function setup(reply: (n: number, prompt: string) => FakeReply, video = 3_000) {
  const cfg: FakeGwConfig = { sent: [], reply: (p, _i, n) => reply(n, p) };
  h = makeHarness({ gw: () => cfg, httpTimings: { timeoutMs: { chat: 3_000, image: 3_000, video } } } as never);
  await seedAccounts(h, ["Mây"]);
  rig = await makeApi(h);
  return cfg;
}
async function until(id: string, ok: (s: string) => boolean = (s) => ["succeeded", "failed", "needs_review"].includes(s)) {
  for (let i = 0; i < 400; i++) {
    h.coord.runScheduler();
    const r = await rig.req("GET", `/v1/jobs/${id}`, { token: rig.gen });
    if (ok(r.json.status)) return r.json;
    await new Promise((res) => setTimeout(res, 15));
  }
  throw new Error("job did not finish");
}
const post = async (json: Record<string, unknown>) => (await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { account: "Mây", ...json } })).json.jobs[0].id as string;
const recheck = (id: string) => rig.req("POST", `/v1/jobs/${id}/recheck`, { token: rig.gen });

describe("museWillDeliverLater", () => {
  it.each([
    PROMISE,
    "I've resubmitted the identical brief once. I'll attach the finished file here when it comes back, with its name, duration, dimensions, and size.",
    "Quick update: the first submission failed with **model_overloaded** and produced no file.\n\nI've resubmitted it. I'll attach the finished file here when it comes back.",
    "Not finished yet — `a.mp4` doesn't exist so far: the generation is still running (about 11 minutes in).\n\nI'll attach that file as soon as it completes.",
    "Mình đang dựng video, xong sẽ gửi file MP4 ở đây.",
  ])("true: %s", (t) => expect(museWillDeliverLater(t)).toBe(true));
  it.each([
    REFUSED_LATER,
    "",
    "Here is your video.",
    "Which ratio do you want? I'll send the video once you choose.",
    "I'll send it soon.\n\nI couldn't finish the video.",
  ])("false: %s", (t) => expect(museWillDeliverLater(t)).toBe(false));
});

describe("a video that arrives after Muse's reply", () => {
  it("keeps waiting past the grace period and never sends twice", async () => {
    const cfg = await setup(() => ({ text: PROMISE, files: [mp4(1)], filesLateMs: 700 }));
    const job = await until(await post({ kind: "video", prompt: "Mèo ăn hạt" }));
    expect(job.status).toBe("succeeded");
    expect(job.outputs).toHaveLength(1);
    expect(cfg.sent).toHaveLength(1);
  });
  it("does not wait when Muse ended by saying it cannot", async () => {
    await setup(() => ({ text: REFUSED_LATER }));
    const t0 = Date.now();
    const job = await until(await post({ kind: "video", prompt: "Mèo ăn hạt" }));
    expect(job.status).toBe("needs_review");
    expect(Date.now() - t0).toBeLessThan(1_500);
  });
  it("goes to review at the time limit; recheck then picks the file up without sending again", async () => {
    const cfg = await setup(() => ({ text: PROMISE, files: [mp4(2)], filesLateMs: 1_200 }), 500);
    const id = await post({ kind: "video", prompt: "Mèo ăn hạt" });
    const stuck = await until(id);
    expect(stuck.status).toBe("needs_review");
    expect(stuck.conversation_id).toBeTruthy();
    expect((await recheck(id)).status).toBe(200);
    let job = await until(id);
    for (let i = 0; i < 4 && job.status === "needs_review"; i++) { await recheck(id); job = await until(id); }
    expect(job.status).toBe("succeeded");
    expect(job.outputs).toHaveLength(1);
    expect(cfg.sent).toHaveLength(1);
  });
  it("recheck is refused for a finished job and after a later message", async () => {
    const cfg = await setup((n) => (n === 0 ? { text: PROMISE } : { text: "Chưa xong." }), 300);
    const id = await post({ kind: "video", prompt: "Mèo ăn hạt" });
    const stuck = await until(id);
    const chat = await post({ kind: "chat", prompt: "Xong chưa?", conversation_id: stuck.conversation_id });
    expect((await until(chat)).status).toBe("succeeded");
    expect((await recheck(chat)).status).toBe(409);
    const late = await recheck(id);
    expect(late.status).toBe(409);
    expect(late.json.code).toBe("job_not_recheckable");
    expect(cfg.sent).toHaveLength(2);
  });
  it("a follow-up message returns the file that landed in the abandoned turn", async () => {
    const { FakeHttpChannel } = await import("../src/main/adapter/fakeGateway");
    const { vi } = await import("vitest");
    await setup((n) => (n === 0 ? { text: PROMISE, files: [mp4(3)], filesLateMs: 500 } : { text: "Đây là file." }), 300);
    const history = FakeHttpChannel.prototype.history;
    // Muse attaches the same workspace path again in its answer to the follow-up.
    const spy = vi.spyOn(FakeHttpChannel.prototype, "history").mockImplementation(async function (this: InstanceType<typeof FakeHttpChannel>, sid) {
      const hist = await history.call(this, sid);
      if (hist.turns.length > 1) hist.turns[1].files.push(...hist.turns[0].files);
      return hist;
    });
    try {
      const stuck = await until(await post({ kind: "video", prompt: "Mèo ăn hạt" }));
      expect(stuck.status).toBe("needs_review");
      await new Promise((r) => setTimeout(r, 500));
      const chat = await until(await post({ kind: "chat", prompt: "Gửi file", conversation_id: stuck.conversation_id }));
      expect(chat.outputs).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });
});
