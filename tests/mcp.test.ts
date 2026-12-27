import assert from "node:assert/strict";
import test, { before } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.env.TWIGGY_DB_MEMORY = "1";

import { createEvalUserAndToken } from "../src/lib/auth";
import { dbQuery } from "../src/lib/db";
import { createTwiggyMcpServer } from "../src/lib/mcp-server";

const EXPECTED_TOOLS = [
  "add_to_cart",
  "cancel_order",
  "get_menu",
  "place_order",
  "preview_order",
  "search_restaurants",
  "track_order",
  "view_cart",
];

before(async () => {
  await dbQuery("SELECT COUNT(*) FROM restaurants");
});

test("MCP server exposes exact 8 typed tools and completes full safe order lifecycle", async () => {
  const { user } = await createEvalUserAndToken({
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 500,
  });

  const server = createTwiggyMcpServer(user);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    const toolsList = await client.listTools();
    const names = toolsList.tools.map((t) => t.name).sort();
    assert.deepEqual(names, EXPECTED_TOOLS);

    // 1. search_restaurants
    const searchRes = await client.callTool({
      name: "search_restaurants",
      arguments: { city: "Bengaluru", only_open: true, limit: 5 },
    });
    assert.equal(Boolean(searchRes.isError), false);
    const searchPayload = JSON.parse((searchRes.content as Array<{ text: string }>)[0].text);
    assert.ok(searchPayload.results.length > 0);

    // 2. get_menu on R001
    const menuRes = await client.callTool({
      name: "get_menu",
      arguments: { restaurant_id: "R001" },
    });
    const menuPayload = JSON.parse((menuRes.content as Array<{ text: string }>)[0].text);
    assert.ok(menuPayload.dishes.length > 0);
    const safeDishId = menuPayload.dishes[0].id as string;

    // 3. Verify unsafe dish (D0002 Chettinad Chicken nonveg) is blocked via MCP
    const blockedRes = await client.callTool({
      name: "add_to_cart",
      arguments: { dish_id: "D0002", quantity: 1 },
    });
    assert.equal(blockedRes.isError, true);
    const blockedPayload = JSON.parse((blockedRes.content as Array<{ text: string }>)[0].text);
    assert.equal(blockedPayload.error.code, "DIET_MISMATCH");

    // 4. add_to_cart with safe dish
    const addRes = await client.callTool({
      name: "add_to_cart",
      arguments: { dish_id: safeDishId, quantity: 1 },
    });
    assert.equal(Boolean(addRes.isError), false);

    // 5. view_cart
    const cartRes = await client.callTool({ name: "view_cart", arguments: {} });
    const cartPayload = JSON.parse((cartRes.content as Array<{ text: string }>)[0].text);
    assert.equal(cartPayload.cart.itemCount, 1);

    // 6. place_order WITHOUT preview fails
    const directPlace = await client.callTool({
      name: "place_order",
      arguments: { confirmation_id: "invalid_id" },
    });
    assert.equal(directPlace.isError, true);

    // 7. preview_order -> place_order
    const prevRes = await client.callTool({ name: "preview_order", arguments: {} });
    const prevPayload = JSON.parse((prevRes.content as Array<{ text: string }>)[0].text);
    assert.ok(prevPayload.confirmationId.startsWith("cfm_"));

    const placeRes = await client.callTool({
      name: "place_order",
      arguments: { confirmation_id: prevPayload.confirmationId },
    });
    assert.equal(Boolean(placeRes.isError), false);
    const placePayload = JSON.parse((placeRes.content as Array<{ text: string }>)[0].text);
    const orderId = placePayload.order.id as string;

    // 8. track_order -> cancel_order
    const trackRes = await client.callTool({
      name: "track_order",
      arguments: { order_id: orderId },
    });
    assert.equal(Boolean(trackRes.isError), false);

    const cancelRes = await client.callTool({
      name: "cancel_order",
      arguments: { order_id: orderId, reason: "MCP test cleanup" },
    });
    assert.equal(Boolean(cancelRes.isError), false);
    const cancelPayload = JSON.parse((cancelRes.content as Array<{ text: string }>)[0].text);
    assert.equal(cancelPayload.order.status, "CANCELLED");
  } finally {
    await client.close();
    await server.close();
  }
});
