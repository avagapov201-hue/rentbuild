import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../app.module';
import { DatabaseService } from '../db/database.service';
import { assertDisposableTestDatabaseUrl } from '../db/disposable-database-url';
import { SYNTHETIC } from '../db/ids';

describe('inbound receive and putaway', () => {
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    assertDisposableTestDatabaseUrl(process.env.DATABASE_URL);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    db = app.get(DatabaseService);
  });

  beforeEach(async () => {
    await db.resetSyntheticState();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function stockByLocation(): Promise<Record<string, number>> {
    const response = await request(app.getHttpServer()).get('/stock').expect(200);
    const inboundLocations = new Set(['LOC-HOLD', 'LOC-RECEIVING', 'LOC-STORAGE-A']);
    return Object.fromEntries(
      response.body.items
        .filter(
          (item: { locationCode: string; skuCode: string }) =>
            inboundLocations.has(item.locationCode) && item.skuCode === SYNTHETIC.skuCode,
        )
        .map((item: { locationCode: string; qty: number }) => [item.locationCode, item.qty]),
    );
  }

  it('receives a prepared shipment when actual quantity matches expected', async () => {
    const current = await request(app.getHttpServer()).get('/inbound-shipments/current').expect(200);
    expect(current.body.shipment.code).toBe(SYNTHETIC.shipmentCode);
    expect(current.body.shipment.status).toBe('prepared');
    expect(current.body.shipment.expectedQty).toBe(SYNTHETIC.expectedQty);

    const receive = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId: 'cmd-receive-1', actualQty: SYNTHETIC.expectedQty })
      .expect(201);

    expect(receive.body.status).toBe('received');
    expect(receive.body.qty).toBe(SYNTHETIC.expectedQty);
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': SYNTHETIC.expectedQty,
      'LOC-STORAGE-A': 0,
    });
  });

  it('moves received goods from receiving to storage and records the journal', async () => {
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId: 'cmd-receive-2', actualQty: SYNTHETIC.expectedQty })
      .expect(201);

    const putaway = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/putaway`)
      .send({ commandId: 'cmd-putaway-2', qty: SYNTHETIC.expectedQty })
      .expect(201);

    expect(putaway.body.status).toBe('putaway_complete');
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': SYNTHETIC.expectedQty,
    });

    const journal = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journal.body.items).toHaveLength(2);
    expect(journal.body.items.map((item: { type: string }) => item.type)).toEqual([
      'receive',
      'putaway',
    ]);
  });

  it('does not double stock when the same command is repeated', async () => {
    const payload = { commandId: 'cmd-receive-replay', actualQty: SYNTHETIC.expectedQty };
    const first = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send(payload)
      .expect(201);
    const replay = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send(payload)
      .expect(201);

    expect(first.body.replayed).toBe(false);
    expect(replay.body.replayed).toBe(true);
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': SYNTHETIC.expectedQty,
      'LOC-STORAGE-A': 0,
    });

    const putawayPayload = { commandId: 'cmd-putaway-replay', qty: SYNTHETIC.expectedQty };
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/putaway`)
      .send(putawayPayload)
      .expect(201);
    const putawayReplay = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/putaway`)
      .send(putawayPayload)
      .expect(201);

    expect(putawayReplay.body.replayed).toBe(true);
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': SYNTHETIC.expectedQty,
    });

    const journal = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journal.body.items).toHaveLength(2);
  });

  it('rejects zero and negative quantities without changing stock', async () => {
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId: 'cmd-zero', actualQty: 0 })
      .expect(400);
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId: 'cmd-negative', actualQty: -3 })
      .expect(400);

    const current = await request(app.getHttpServer()).get('/inbound-shipments/current').expect(200);
    expect(current.body.shipment.status).toBe('prepared');
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': 0,
    });
    const journal = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journal.body.items).toHaveLength(0);
  });

  it('returns 409 when the same commandId is reused with a different type or payload', async () => {
    const commandId = 'cmd-shared-conflict';
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId, actualQty: SYNTHETIC.expectedQty })
      .expect(201);

    const putawayReuse = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/putaway`)
      .send({ commandId, qty: SYNTHETIC.expectedQty })
      .expect(409);
    expect(putawayReuse.body.error).toBe('command_conflict');
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': SYNTHETIC.expectedQty,
      'LOC-STORAGE-A': 0,
    });

    const qtyReuse = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId, actualQty: SYNTHETIC.expectedQty + 1 })
      .expect(409);
    expect(qtyReuse.body.error).toBe('command_conflict');
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': SYNTHETIC.expectedQty,
      'LOC-STORAGE-A': 0,
    });

    const otherShipment = await request(app.getHttpServer())
      .post('/inbound-shipments/88888888-8888-4888-8888-888888888888/receive')
      .send({ commandId, actualQty: SYNTHETIC.expectedQty })
      .expect(409);
    expect(otherShipment.body.error).toBe('command_conflict');

    const journalAfterReceive = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journalAfterReceive.body.items).toHaveLength(1);

    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/putaway`)
      .send({ commandId: 'cmd-putaway-conflict', qty: SYNTHETIC.expectedQty })
      .expect(201);

    const putawayQtyReuse = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/putaway`)
      .send({ commandId: 'cmd-putaway-conflict', qty: SYNTHETIC.expectedQty - 1 })
      .expect(409);
    expect(putawayQtyReuse.body.error).toBe('command_conflict');

    const receiveReuse = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId: 'cmd-putaway-conflict', actualQty: SYNTHETIC.expectedQty })
      .expect(409);
    expect(receiveReuse.body.error).toBe('command_conflict');

    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': SYNTHETIC.expectedQty,
    });
    const journal = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journal.body.items).toHaveLength(2);
  });

  it('rejects a quantity mismatch and leaves inventory unchanged', async () => {
    const response = await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId: 'cmd-mismatch', actualQty: SYNTHETIC.expectedQty - 1 })
      .expect(409);

    expect(response.body.error).toBe('quantity_mismatch');
    const current = await request(app.getHttpServer()).get('/inbound-shipments/current').expect(200);
    expect(current.body.shipment.status).toBe('prepared');
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': 0,
    });
    const journal = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journal.body.items).toHaveLength(0);
  });

  it('keeps confirmed stock and journal after reconnecting to PostgreSQL', async () => {
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId: 'cmd-persist-receive', actualQty: SYNTHETIC.expectedQty })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/putaway`)
      .send({ commandId: 'cmd-persist-putaway', qty: SYNTHETIC.expectedQty })
      .expect(201);

    await app.close();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    db = app.get(DatabaseService);

    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': SYNTHETIC.expectedQty,
    });
    const journal = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journal.body.items).toHaveLength(2);
    const current = await request(app.getHttpServer()).get('/inbound-shipments/current').expect(200);
    expect(current.body.shipment.status).toBe('putaway_complete');
  });
});

describe('fbs order reservation', () => {
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    assertDisposableTestDatabaseUrl(process.env.DATABASE_URL);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    db = app.get(DatabaseService);
  });

  beforeEach(async () => {
    await db.resetSyntheticState();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function stockByLocation(): Promise<Record<string, number>> {
    const response = await request(app.getHttpServer()).get('/stock').expect(200);
    const inboundLocations = new Set(['LOC-HOLD', 'LOC-RECEIVING', 'LOC-STORAGE-A']);
    return Object.fromEntries(
      response.body.items
        .filter(
          (item: { locationCode: string; skuCode: string }) =>
            inboundLocations.has(item.locationCode) && item.skuCode === SYNTHETIC.skuCode,
        )
        .map((item: { locationCode: string; qty: number }) => [item.locationCode, item.qty]),
    );
  }

  async function placeSyntheticStock(): Promise<void> {
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId: 'cmd-reserve-receive', actualQty: SYNTHETIC.expectedQty })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/putaway`)
      .send({ commandId: 'cmd-reserve-putaway', qty: SYNTHETIC.expectedQty })
      .expect(201);
  }

  async function setPickBalance(locationId: string, qty: number): Promise<void> {
    await db.query(
      `INSERT INTO stock_balances (sku_id, location_id, qty)
       VALUES ($1, $2, $3)
       ON CONFLICT (sku_id, location_id) DO UPDATE SET qty = EXCLUDED.qty`,
      [SYNTHETIC.skuId, locationId, qty],
    );
  }

  async function pickAllocations(): Promise<
    Array<{ order_id: string; location_id: string; qty: number; status: string }>
  > {
    const result = await db.query<{
      order_id: string;
      location_id: string;
      qty: number;
      status: string;
    }>(
      `SELECT order_id, location_id, qty, status
       FROM pick_reservations
       WHERE sku_id = $1
       ORDER BY location_id, order_id`,
      [SYNTHETIC.skuId],
    );
    return result.rows.map((row) => ({
      order_id: row.order_id,
      location_id: row.location_id,
      qty: Number(row.qty),
      status: row.status,
    }));
  }

  async function reservationCount(): Promise<number> {
    const result = await db.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM stock_reservations',
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  it('opens the synthetic FBS order and reserves placed available stock', async () => {
    await placeSyntheticStock();
    await setPickBalance(SYNTHETIC.pickLocationAId, SYNTHETIC.expectedQty);

    const current = await request(app.getHttpServer()).get('/fbs-orders/current').expect(200);
    expect(current.body.order.code).toBe(SYNTHETIC.fbsOrderCode);
    expect(current.body.order.status).toBe('open');
    expect(current.body.order.line.sku.code).toBe(SYNTHETIC.skuCode);
    expect(current.body.order.line.requestedQty).toBe(SYNTHETIC.fbsRequestedQty);
    expect(current.body.order.availableQty).toBe(SYNTHETIC.expectedQty);
    expect(current.body.order.reservation).toBeNull();

    const reserved = await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send({ commandId: 'cmd-reserve-ok', qty: SYNTHETIC.fbsRequestedQty })
      .expect(201);

    expect(reserved.body.status).toBe('reserved');
    expect(reserved.body.qty).toBe(SYNTHETIC.fbsRequestedQty);
    expect(reserved.body.availableQty).toBe(SYNTHETIC.expectedQty - SYNTHETIC.fbsRequestedQty);
    expect(reserved.body.replayed).toBe(false);
    expect(reserved.body.allocations).toEqual([
      { locationCode: SYNTHETIC.pickLocationACode, qty: SYNTHETIC.fbsRequestedQty },
    ]);

    const after = await request(app.getHttpServer()).get('/fbs-orders/current').expect(200);
    expect(after.body.order.status).toBe('reserved');
    expect(after.body.order.line.reservedQty).toBe(SYNTHETIC.fbsRequestedQty);
    expect(after.body.order.reservation.qty).toBe(SYNTHETIC.fbsRequestedQty);
    expect(after.body.order.availableQty).toBe(SYNTHETIC.expectedQty - SYNTHETIC.fbsRequestedQty);
    expect(await reservationCount()).toBe(1);
    expect(await pickAllocations()).toEqual([
      {
        order_id: SYNTHETIC.fbsOrderId,
        location_id: SYNTHETIC.pickLocationAId,
        qty: SYNTHETIC.fbsRequestedQty,
        status: 'active',
      },
    ]);
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': SYNTHETIC.expectedQty,
    });
  });

  it('does not create a second reservation when the same command is repeated', async () => {
    await placeSyntheticStock();
    await setPickBalance(SYNTHETIC.pickLocationAId, SYNTHETIC.expectedQty);
    const payload = { commandId: 'cmd-reserve-replay', qty: SYNTHETIC.fbsRequestedQty };

    const first = await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send(payload)
      .expect(201);
    const replay = await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send(payload)
      .expect(201);

    expect(first.body.replayed).toBe(false);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.qty).toBe(SYNTHETIC.fbsRequestedQty);
    expect(await reservationCount()).toBe(1);
    expect(await pickAllocations()).toHaveLength(1);

    const current = await request(app.getHttpServer()).get('/fbs-orders/current').expect(200);
    expect(current.body.order.line.reservedQty).toBe(SYNTHETIC.fbsRequestedQty);
    expect(current.body.order.availableQty).toBe(SYNTHETIC.expectedQty - SYNTHETIC.fbsRequestedQty);
  });

  it('rejects a reservation that exceeds available stock without changing accounting', async () => {
    await placeSyntheticStock();
    await setPickBalance(SYNTHETIC.pickLocationAId, SYNTHETIC.fbsRequestedQty - 1);

    const response = await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send({ commandId: 'cmd-reserve-short', qty: SYNTHETIC.fbsRequestedQty })
      .expect(409);

    expect(response.body.error).toBe('insufficient_available');
    expect(response.body.message).toMatch(/доступного остатка/i);
    expect(await reservationCount()).toBe(0);
    expect(await pickAllocations()).toEqual([]);

    const current = await request(app.getHttpServer()).get('/fbs-orders/current').expect(200);
    expect(current.body.order.status).toBe('open');
    expect(current.body.order.line.reservedQty).toBe(0);
    expect(current.body.order.availableQty).toBe(SYNTHETIC.fbsRequestedQty - 1);
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': SYNTHETIC.expectedQty,
    });
  });

  it('rejects reservation of stock that is still on receiving', async () => {
    await request(app.getHttpServer())
      .post(`/inbound-shipments/${SYNTHETIC.shipmentId}/receive`)
      .send({ commandId: 'cmd-reserve-receiving', actualQty: SYNTHETIC.expectedQty })
      .expect(201);

    const response = await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send({ commandId: 'cmd-reserve-from-receiving', qty: SYNTHETIC.fbsRequestedQty })
      .expect(409);

    expect(response.body.error).toBe('stock_not_reservable');
    expect(response.body.message).toMatch(/приёмке, хранении или в HOLD/i);
    expect(await reservationCount()).toBe(0);
    expect(await pickAllocations()).toEqual([]);
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': 0,
      'LOC-RECEIVING': SYNTHETIC.expectedQty,
      'LOC-STORAGE-A': 0,
    });
    const current = await request(app.getHttpServer()).get('/fbs-orders/current').expect(200);
    expect(current.body.order.status).toBe('open');
    expect(current.body.order.availableQty).toBe(0);
  });

  it('rejects reservation of stock held in HOLD', async () => {
    await placeSyntheticStock();
    await db.query(
      `UPDATE stock_balances SET qty = 0 WHERE sku_id = $1 AND location_id = $2`,
      [SYNTHETIC.skuId, SYNTHETIC.storageLocationId],
    );
    await db.query(
      `INSERT INTO stock_balances (sku_id, location_id, qty)
       VALUES ($1, $2, $3)
       ON CONFLICT (sku_id, location_id) DO UPDATE SET qty = EXCLUDED.qty`,
      [SYNTHETIC.skuId, SYNTHETIC.holdLocationId, SYNTHETIC.expectedQty],
    );

    const response = await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send({ commandId: 'cmd-reserve-from-hold', qty: SYNTHETIC.fbsRequestedQty })
      .expect(409);

    expect(response.body.error).toBe('stock_not_reservable');
    expect(await reservationCount()).toBe(0);
    expect(await pickAllocations()).toEqual([]);
    expect(await stockByLocation()).toEqual({
      'LOC-HOLD': SYNTHETIC.expectedQty,
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': 0,
    });
    const current = await request(app.getHttpServer()).get('/fbs-orders/current').expect(200);
    expect(current.body.order.status).toBe('open');
    expect(current.body.order.availableQty).toBe(0);
  });

  it('splits a full reservation across pick cells by SKU priority', async () => {
    await db.query(`UPDATE fbs_order_lines SET requested_qty = 9 WHERE id = $1`, [
      SYNTHETIC.fbsOrderLineId,
    ]);
    await setPickBalance(SYNTHETIC.pickLocationAId, 5);
    await setPickBalance(SYNTHETIC.pickLocationBId, 6);

    const reserved = await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send({ commandId: 'cmd-reserve-split', qty: 9 })
      .expect(201);

    expect(reserved.body.allocations).toEqual([
      { locationCode: SYNTHETIC.pickLocationACode, qty: 5 },
      { locationCode: SYNTHETIC.pickLocationBCode, qty: 4 },
    ]);
    expect(await reservationCount()).toBe(1);
    expect(await pickAllocations()).toEqual([
      {
        order_id: SYNTHETIC.fbsOrderId,
        location_id: SYNTHETIC.pickLocationAId,
        qty: 5,
        status: 'active',
      },
      {
        order_id: SYNTHETIC.fbsOrderId,
        location_id: SYNTHETIC.pickLocationBId,
        qty: 4,
        status: 'active',
      },
    ]);
  });

  it('rejects the whole line when combined free pick stock is short', async () => {
    await db.query(`UPDATE fbs_order_lines SET requested_qty = 9 WHERE id = $1`, [
      SYNTHETIC.fbsOrderLineId,
    ]);
    await setPickBalance(SYNTHETIC.pickLocationAId, 3);
    await setPickBalance(SYNTHETIC.pickLocationBId, 2);
    await setPickBalance(SYNTHETIC.storageLocationId, 20);

    const response = await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send({ commandId: 'cmd-reserve-split-short', qty: 9 })
      .expect(409);

    expect(response.body.error).toBe('insufficient_available');
    expect(await reservationCount()).toBe(0);
    expect(await pickAllocations()).toEqual([]);
    const current = await request(app.getHttpServer()).get('/fbs-orders/current').expect(200);
    expect(current.body.order.status).toBe('open');
    expect(current.body.order.line.reservedQty).toBe(0);
    expect(current.body.order.availableQty).toBe(5);
  });

  it('keeps the reservation after reconnecting to PostgreSQL', async () => {
    await placeSyntheticStock();
    await setPickBalance(SYNTHETIC.pickLocationAId, SYNTHETIC.expectedQty);
    await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send({ commandId: 'cmd-reserve-persist', qty: SYNTHETIC.fbsRequestedQty })
      .expect(201);

    await app.close();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    db = app.get(DatabaseService);

    const current = await request(app.getHttpServer()).get('/fbs-orders/current').expect(200);
    expect(current.body.order.status).toBe('reserved');
    expect(current.body.order.line.reservedQty).toBe(SYNTHETIC.fbsRequestedQty);
    expect(current.body.order.availableQty).toBe(SYNTHETIC.expectedQty - SYNTHETIC.fbsRequestedQty);
    expect(await reservationCount()).toBe(1);
    expect(await pickAllocations()).toHaveLength(1);
  });
});
