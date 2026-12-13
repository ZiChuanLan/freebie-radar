import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveKind } from "../src/server/enrich/kind.ts";

/**
 * 文章流 host 上限（`ARTICLE_STREAM_HOSTS`）。
 *
 * 数据证据：rss-smzdm 最新 100 条里 100 条 URL 都是 post.smzdm.com，
 * AI 判定分布 info 86 / noise 9 / deal 3 / freebie 1 / opensource 1，
 * 非 info 的 5 条逐条拉过，freebie/deal/opensource 三边都有误判样本：
 *   freebie    | id=220466 | 全网免费借"黑海号"吃火锅（现象解读，零可领取对象）
 *   deal       | id=220155 | 《乐高星球大战》Switch版原价59.99现5.99美元（文章里的参考价）
 *   deal       | id=219677 | 《邪恶冥刻》22元创史低（同上）
 *   opensource | id=219666 | 宇树把机器人技能写成Markdown（文章，不是源码发布）
 * 这些域下抓到的是社区投稿/攻略/晒物，不是领取入口；没有可领取对象时 kind 上限是 info。
 */

const POST = "https://post.smzdm.com/p/av7k9d9p/";
/** 同一个站点但不是投稿流的页面：不受 host 上限影响。 */
const SITE_PAGE = "https://www.smzdm.com/p/xxx";
const GITHUB = "https://github.com/example/robot-skills";

const base = { summary: "" };

test("回归锚点：post.smzdm.com 的「现象解读」文不再进真福利（id=220466）", () => {
  const ctx = {
    ...base,
    title: '全网免费借"黑海号"吃火锅：你花出去的钱，正在替别人保级',
    category: "other",
    obtain: "conditional",
    sourceId: "rss-smzdm",
  };
  assert.equal(resolveKind("freebie", true, { ...ctx, url: POST }), "info");
  // 同一条内容换到非文章流 host，行为与改动前一致（AI 判 freebie 就还是 freebie）
  assert.equal(resolveKind("freebie", true, { ...ctx, url: SITE_PAGE }), "freebie");
});

test("post.smzdm.com 上被误判成 opensource 的文章也压到 info（id=219666）", () => {
  const ctx = {
    ...base,
    title: "宇树把机器人技能写成Markdown，写代码的人该抄这份文档",
    category: "opensource",
    obtain: "free",
    sourceId: "rss-smzdm",
  };
  // 分类是 opensource → 有「项目证据」，hardContradiction 不会动它，只有 host 上限能压住
  assert.equal(resolveKind("opensource", true, { ...ctx, url: POST }), "info");
  // 真的在发源码（仓库 URL）照旧是开源项目
  assert.equal(resolveKind("opensource", true, { ...ctx, url: GITHUB }), "opensource");
});

test("post.smzdm.com 上的参考价文章不算好价（id=220155 / id=219677）", () => {
  const lego = {
    ...base,
    title: "《乐高星球大战》Switch版原价59.99现5.99美元",
    category: "game",
    obtain: "paid",
    price: 5.99,
    isFree: false,
    sourceId: "rss-smzdm",
  };
  assert.equal(resolveKind("deal", true, { ...lego, url: POST }), "info");
  assert.equal(resolveKind("deal", true, { ...lego, url: SITE_PAGE }), "deal");

  const inscription = {
    ...base,
    title: "《邪恶冥刻》22元创史低，12月17日结束：买前先想清这三件事",
    category: "game",
    obtain: "paid",
    price: 22,
    isFree: false,
    sourceId: "rss-smzdm",
  };
  assert.equal(resolveKind("deal", true, { ...inscription, url: POST }), "info");
});

test("有明确可领取对象时不降级：同 host 的领取文仍是 freebie", () => {
  const ctx = {
    ...base,
    title: "XX 免费领取 30 天会员",
    category: "media",
    obtain: "free",
    sourceId: "rss-smzdm",
  };
  assert.equal(resolveKind("freebie", true, { ...ctx, url: POST }), "freebie");
});

test("有领取动作时 deal 照旧保留；纯券后价没有领取证据，会被压成 info", () => {
  const withClaim = {
    ...base,
    title: "领取 10 元优惠券，券后 9.9 元到手",
    category: "goods",
    obtain: "paid",
    price: 9.9,
    isFree: false,
    sourceId: "rss-smzdm",
  };
  // 「领取」是可领取对象 → 不降级，好价还是好价
  assert.equal(resolveKind("deal", true, { ...withClaim, url: POST }), "deal");

  const couponOnly = {
    ...base,
    title: "某款剃须刀 券后 9.9 元，站内优惠券叠加更便宜",
    category: "goods",
    obtain: "paid",
    price: 9.9,
    isFree: false,
    sourceId: "rss-smzdm",
  };
  // 如实记录现状：优惠券不在四类领取证据（claim/赠送/兑换码/权益）里，所以纯券后价也被压成 info
  assert.equal(resolveKind("deal", true, { ...couponOnly, url: POST }), "info");
  assert.equal(resolveKind("deal", true, { ...couponOnly, url: SITE_PAGE }), "deal");
});

test("其他 host 完全不受影响", () => {
  const ctx = {
    ...base,
    title: '全网免费借"黑海号"吃火锅：你花出去的钱，正在替别人保级',
    category: "other",
    obtain: "conditional",
    sourceId: "rss-smzdm",
  };
  assert.equal(resolveKind("freebie", true, ctx), "freebie");
  assert.equal(resolveKind("freebie", true, { ...ctx, url: SITE_PAGE }), "freebie");
  assert.equal(resolveKind("freebie", true, { ...ctx, url: "https://post.smzdm.com.evil.example/p/x" }), "freebie");
});

test("noise 在任何 host 下都不被改成 info", () => {
  assert.equal(resolveKind("freebie", false, { ...base, title: "全站促销汇总", url: POST }), "noise");
  assert.equal(resolveKind("noise", false, { ...base, title: "全站促销汇总", url: POST }), "noise");
});

test("null / 空 / 坏 URL 不抛异常，行为与改动前一致", () => {
  const ctx = { ...base, title: "闲聊一段：最近捡漏的几种思路", category: "other", obtain: "free" };
  assert.equal(resolveKind("freebie", true, ctx), "freebie");
  assert.equal(resolveKind("freebie", true, { ...ctx, url: null }), "freebie");
  assert.equal(resolveKind("freebie", true, { ...ctx, url: "" }), "freebie");
  assert.equal(resolveKind("freebie", true, { ...ctx, url: "not a url" }), "freebie");
  assert.equal(resolveKind("freebie", true, { ...ctx, url: "post.smzdm.com/p/x" }), "freebie");
});
