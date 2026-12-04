const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const ts = require("typescript");

function loadRoute(filename, mocks) {
  const source = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(source, {
    exports, console,
    require: (name) => {
      if (name === "next/server") return { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } };
      if (!(name in mocks)) throw new Error(`Unexpected import: ${name}`);
      return mocks[name];
    },
  });
  return exports;
}

function setup(menu = [{ id: "dish", priceCents: 12900 }]) {
  const writes = [];
  const queries = [];
  const route = loadRoute("app/api/orders/route.ts", {
    "@/lib/prisma": { prisma: {
      menuItem: { findMany: async (query) => { queries.push(query); return menu; } },
      order: { create: async ({ data }) => { writes.push(data); return { ...data, id: "order" }; } },
    } },
    "@/lib/get-current-user": { getCurrentUser: async () => null },
    "@/lib/email": { sendOrderConfirmation: async () => assert.fail("Unexpected email") },
  });
  const body = { items: [{ id: "dish", qty: 2, priceCents: 0 }], type: "PICKUP", paymentMethod: "ON_PICKUP", restaurantId: "restaurant", contactName: "Name", contactPhone: "123" };
  return { writes, queries, body, post: (value) => route.POST({ json: async () => value }) };
}

test("ignores forged client prices and stores database prices", async () => {
  const ctx = setup();
  assert.equal((await ctx.post(ctx.body)).status, 201);
  assert.equal(ctx.writes[0].totalCents, 25800);
  assert.equal(ctx.writes[0].items.create[0].priceAtOrder, 12900);
  assert.equal(ctx.queries[0].where.isAvailable, true);
  assert.equal(ctx.queries[0].where.restaurants.some.id, "restaurant");
  assert.equal(ctx.queries[0].where.restaurants.some.isActive, true);
});

test("rejects invalid quantities before database access", async () => {
  for (const qty of [0, -1, 1.5, "2", null, 2147483648, Number.MAX_SAFE_INTEGER]) {
    const ctx = setup();
    ctx.body.items[0].qty = qty;
    assert.equal((await ctx.post(ctx.body)).status, 400);
    assert.equal(ctx.writes.length, 0);
    assert.equal(ctx.queries.length, 0);
  }
});

test("rejects malformed carts, duplicate IDs and malformed JSON", async () => {
  for (const items of [null, {}, [], [null], [{ id: "", qty: 1 }], [{ id: "dish", qty: 1 }, { id: "dish", qty: 1 }]]) {
    const ctx = setup();
    assert.equal((await ctx.post({ ...ctx.body, items })).status, 400);
    assert.equal(ctx.writes.length, 0);
  }
  const ctx = setup();
  assert.equal((await ctx.post(null)).status, 400);
});

test("rejects missing or unavailable dishes and overflowing totals", async () => {
  for (const menu of [[], [{ id: "dish", priceCents: 2147483647 }], [{ id: "dish", priceCents: -1 }], [{ id: "dish", priceCents: 0 }]]) {
    const ctx = setup(menu);
    assert.equal((await ctx.post(ctx.body)).status, 400);
    assert.equal(ctx.writes.length, 0);
  }
});

test("restaurant PATCH and DELETE are discoverable and require authentication", async () => {
  const route = loadRoute("app/api/admin/restaurants/[id]/route.ts", {
    "@/lib/prisma": { prisma: {} },
    "@/lib/get-current-admin": { getCurrentAdmin: async () => null },
  });
  for (const method of ["PATCH", "DELETE"]) {
    assert.equal((await route[method]({}, { params: Promise.resolve({ id: "restaurant" }) })).status, 401);
  }
});

test("restaurant PATCH and DELETE call the database for authenticated admins", async () => {
  const calls = [];
  const route = loadRoute("app/api/admin/restaurants/[id]/route.ts", {
    "@/lib/prisma": { prisma: { restaurant: {
      update: async (query) => { calls.push(query); return { id: query.where.id, ...query.data }; },
      delete: async (query) => { calls.push(query); },
    } } },
    "@/lib/get-current-admin": { getCurrentAdmin: async () => ({ id: "admin" }) },
  });
  const context = { params: Promise.resolve({ id: "restaurant" }) };
  const result = await route.PATCH({ json: async () => ({ name: "Updated" }) }, context);
  assert.equal(result.body.name, "Updated");
  assert.equal((await route.DELETE({}, context)).body.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.where.id === "restaurant"));
});

test("seed refuses missing credentials before database writes", async () => {
  let exitCode;
  let disconnected = false;
  vm.runInNewContext(fs.readFileSync("prisma/seed.js", "utf8"), {
    Buffer,
    process: { env: {}, argv: [], exit: (code) => { exitCode = code; } },
    console: { error: () => {} },
    require: (name) => name === "bcryptjs" ? {} : {
      PrismaClient: class { async $disconnect() { disconnected = true; } },
    },
  });
  await new Promise(setImmediate);
  assert.equal(exitCode, 1);
  assert.equal(disconnected, true);
});
