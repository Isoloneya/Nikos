import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/get-current-user";
import { sendOrderConfirmation } from "@/lib/email";

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Некоректний запит" }, { status: 400 });
  }
  const { items, type, address, paymentMethod, contactName, contactPhone, contactEmail, comment, restaurantId } = body;

  if (!Array.isArray(items) || items.length === 0) {
    return NextResponse.json({ error: "Кошик порожній" }, { status: 400 });
  }
  if (![restaurantId, contactName, contactPhone].every((value) => typeof value === "string" && value.trim())) {
    return NextResponse.json({ error: "Заповніть обов'язкові поля" }, { status: 400 });
  }
  if (!["DELIVERY", "PICKUP"].includes(type) || !["ONLINE", "ON_PICKUP"].includes(paymentMethod)
    || [address, contactEmail, comment].some((value) => value != null && typeof value !== "string")) {
    return NextResponse.json({ error: "Некоректні дані замовлення" }, { status: 400 });
  }
  if (type === "DELIVERY" && !address) {
    return NextResponse.json({ error: "Вкажіть адресу доставки" }, { status: 400 });
  }

  if (items.some((item) => !item || typeof item.id !== "string" || !item.id.trim()
    || !Number.isSafeInteger(item.qty) || item.qty <= 0 || item.qty > 2147483647)
    || new Set(items.map((item) => item.id)).size !== items.length) {
    return NextResponse.json({ error: "Некоректні позиції або кількість" }, { status: 400 });
  }

  const menuItems = await prisma.menuItem.findMany({
    where: {
      id: { in: items.map((item) => item.id) },
      isAvailable: true,
      restaurants: { some: { id: restaurantId, isActive: true } },
    },
    select: { id: true, priceCents: true },
  });
  if (menuItems.length !== items.length) {
    return NextResponse.json({ error: "Деякі страви недоступні в цьому ресторані" }, { status: 400 });
  }
  const prices = new Map(menuItems.map((item) => [item.id, item.priceCents]));
  const orderItems = items.map((item: { id: string; qty: number }) => ({
    menuItemId: item.id,
    quantity: item.qty,
    priceAtOrder: prices.get(item.id)!,
  }));
  const totalCents = orderItems.reduce((sum, item) => sum + item.priceAtOrder * item.quantity, 0);
  if (orderItems.some((item) => !Number.isSafeInteger(item.priceAtOrder) || item.priceAtOrder <= 0)
    || !Number.isSafeInteger(totalCents) || totalCents > 2147483647) {
    return NextResponse.json({ error: "Некоректна сума замовлення" }, { status: 400 });
  }
  const user = await getCurrentUser();

  const order = await prisma.order.create({
    data: {
      type,
      address: address || null,
      paymentMethod,
      totalCents,
      contactName,
      contactPhone,
      comment: comment || null,
      restaurantId,
      userId: user?.id ?? null,
      items: {
        create: orderItems,
      },
    },
    include: { items: { include: { menuItem: true } } },
  });

  const emailTo = contactEmail || user?.email;
  if (emailTo) {
    try {
      await sendOrderConfirmation({
        email: emailTo,
        contactName,
        orderId: order.id,
        totalCents: order.totalCents,
        type: order.type,
        items: order.items.map((i) => ({ name: i.menuItem.name, quantity: i.quantity })),
      });
    } catch (e) {
      console.error("Не вдалося надіслати email підтвердження замовлення:", e);
    }
  }

  return NextResponse.json(order, { status: 201 });
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Не авторизовано" }, { status: 401 });
  }

  const orders = await prisma.order.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    include: { items: { include: { menuItem: true } } },
  });

  return NextResponse.json(orders);
}
