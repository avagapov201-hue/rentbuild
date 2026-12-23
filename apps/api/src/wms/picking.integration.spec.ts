import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../app.module';
import { DatabaseService } from '../db/database.service';
import { assertDisposableTestDatabaseUrl } from '../db/disposable-database-url';
import { SYNTHETIC } from '../db/ids';

describe('synthetic fbs picking', () => {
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

  async function setBalance(skuId: string, locationId: string, qty: number): Promise<void> {
    await db.query(
      `INSERT INTO stock_balances (sku_id, location_id, qty)
       VALUES ($1, $2, $3)
       ON CONFLICT (sku_id, location_id) DO UPDATE SET qty = EXCLUDED.qty`,
      [skuId, locationId, qty],
    );
  }

  async function snapshot() {
    const balances = await db.query<{ sku_id: string; location_id: string; qty: number }>(
      `SELECT sku_id, location_id, qty FROM stock_balances ORDER BY sku_id, location_id`,
    );
    const pickReservations = await db.query<{
      sku_id: string;
      location_id: string;
      qty: number;
      status: string;
    }>(
      `SELECT sku_id, location_id, qty, status
       FROM pick_reservations
       WHERE order_id = $1
       ORDER BY sku_id, location_id`,
      [SYNTHETIC.pickOrderId],
    );
    const stockReservations = await db.query<{ sku_id: string; qty: number; status: string }>(
      `SELECT sku_id, qty, status
       FROM stock_reservations
       WHERE order_id = $1
       ORDER BY sku_id`,
      [SYNTHETIC.pickOrderId],
    );
    const operations = await db.query<{ type: string; qty: number; command_id: string }>(
      `SELECT type, qty, command_id FROM operations ORDER BY created_at, id`,
    );
    return {
      balances: balances.rows.map((row) => ({
        sku_id: row.sku_id,
        location_id: row.location_id,
        qty: Number(row.qty),
      })),
      pickReservations: pickReservations.rows.map((row) => ({
        sku_id: row.sku_id,
        location_id: row.location_id,
        qty: Number(row.qty),
        status: row.status,
      })),
      stockReservations: stockReservations.rows.map((row) => ({
        sku_id: row.sku_id,
        qty: Number(row.qty),
        status: row.status,
      })),
      operations: operations.rows.map((row) => ({
        type: row.type,
        qty: Number(row.qty),
        command_id: row.command_id,
      })),
    };
  }

  async function qtyAt(skuId: string, locationId: string): Promise<number> {
    const result = await db.query<{ qty: number }>(
      `SELECT qty FROM stock_balances WHERE sku_id = $1 AND location_id = $2`,
      [skuId, locationId],
    );
    return result.rows[0] ? Number(result.rows[0].qty) : 0;
  }

  async function reservePickOrder(): Promise<void> {
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 6);
    await setBalance(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId, 4);
    await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.pickOrderId}/reserve`)
      .send({
        commandId: 'cmd-pick-reserve',
        qty: SYNTHETIC.pickOrderSku1Qty + SYNTHETIC.pickOrderSku2Qty,
      })
      .expect(201);
  }

  async function currentTaskId(): Promise<string> {
    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    expect(current.body.pickable).toBe(true);
    expect(current.body.task.id).toBeTruthy();
    return current.body.task.id as string;
  }

  function fullPicks() {
    return [
      {
        skuCode: SYNTHETIC.skuCode,
        locationCode: SYNTHETIC.pickLocationACode,
        qty: SYNTHETIC.pickOrderSku1Qty,
      },
      {
        skuCode: SYNTHETIC.sku2Code,
        locationCode: SYNTHETIC.pickLocationACode,
        qty: SYNTHETIC.pickOrderSku2Qty,
      },
    ];
  }

  it('picks a reserved two-SKU order into PACK-01 and consumes allocations', async () => {
    await reservePickOrder();
    const before = await snapshot();
    const taskId = await currentTaskId();

    const confirmed = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({ commandId: 'cmd-pick-full', picks: fullPicks() })
      .expect(201);

    expect(confirmed.body.status).toBe('ready_to_pack');
    expect(confirmed.body.moved).toBe(true);
    expect(confirmed.body.packLocationCode).toBe(SYNTHETIC.packLocationCode);
    expect(confirmed.body.replayed).toBe(false);

    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    expect(current.body.order.status).toBe('ready_to_pack');
    expect(current.body.pickable).toBe(false);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId)).toBe(
      6 - SYNTHETIC.pickOrderSku1Qty,
    );
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId)).toBe(
      4 - SYNTHETIC.pickOrderSku2Qty,
    );
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku1Qty);
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku2Qty);

    const after = await snapshot();
    expect(after.pickReservations.every((row) => row.status === 'consumed')).toBe(true);
    expect(after.stockReservations.every((row) => row.status === 'consumed')).toBe(true);
    expect(after.operations.filter((row) => row.type === 'pick')).toHaveLength(2);
    expect(before.operations).toHaveLength(0);
  });

  it('picks a split line only from its two allocated cells and ignores free stock in a third cell', async () => {
    await db.query(`UPDATE fbs_order_lines SET requested_qty = 9 WHERE id = $1`, [
      SYNTHETIC.pickOrderLine1Id,
    ]);
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 5);
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationBId, 6);
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationCId, 4);
    await setBalance(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId, 3);
    await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.pickOrderId}/reserve`)
      .send({ commandId: 'cmd-pick-split-reserve', qty: 9 + SYNTHETIC.pickOrderSku2Qty })
      .expect(201);

    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    const sku1 = current.body.order.lines.find(
      (line: { sku: { code: string } }) => line.sku.code === SYNTHETIC.skuCode,
    );
    expect(sku1.allocations).toEqual([
      { locationCode: SYNTHETIC.pickLocationACode, qty: 5 },
      { locationCode: SYNTHETIC.pickLocationBCode, qty: 4 },
    ]);

    const foreign = await request(app.getHttpServer())
      .post(`/picks/${current.body.task.id}/confirm`)
      .send({
        commandId: 'cmd-pick-foreign-cell',
        picks: [
          { skuCode: SYNTHETIC.skuCode, locationCode: SYNTHETIC.pickLocationACode, qty: 5 },
          { skuCode: SYNTHETIC.skuCode, locationCode: SYNTHETIC.pickLocationCCode, qty: 4 },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);
    expect(foreign.body.error).toBe('pick_cell_mismatch');
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationCId)).toBe(4);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(0);

    const confirmed = await request(app.getHttpServer())
      .post(`/picks/${current.body.task.id}/confirm`)
      .send({
        commandId: 'cmd-pick-split-ok',
        picks: [
          { skuCode: SYNTHETIC.skuCode, locationCode: SYNTHETIC.pickLocationACode, qty: 5 },
          { skuCode: SYNTHETIC.skuCode, locationCode: SYNTHETIC.pickLocationBCode, qty: 4 },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(201);

    expect(confirmed.body.moved).toBe(true);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId)).toBe(0);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationBId)).toBe(2);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationCId)).toBe(4);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(9);
  });

  it('rejects a wrong SKU without changing balances, allocations or the journal', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const before = await snapshot();

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: 'cmd-pick-wrong-sku',
        picks: [
          {
            skuCode: 'SKU-UNKNOWN',
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku1Qty,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);

    expect(response.body.error).toBe('pick_sku_mismatch');
    expect(await snapshot()).toEqual(before);
  });

  it('rejects an unassigned cell even when it has free stock', async () => {
    await reservePickOrder();
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationBId, 8);
    const taskId = await currentTaskId();
    const before = await snapshot();

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: 'cmd-pick-wrong-cell',
        picks: [
          {
            skuCode: SYNTHETIC.skuCode,
            locationCode: SYNTHETIC.pickLocationBCode,
            qty: SYNTHETIC.pickOrderSku1Qty,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);

    expect(response.body.error).toBe('pick_cell_mismatch');
    expect(await snapshot()).toEqual(before);
  });

  it('rejects over-pick without consuming free or reserved stock', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const before = await snapshot();

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: 'cmd-pick-over',
        picks: [
          {
            skuCode: SYNTHETIC.skuCode,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku1Qty + 1,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);

    expect(response.body.error).toBe('pick_over_qty');
    expect(await snapshot()).toEqual(before);
  });

  it('rejects a short line, keeps the reservation and marks the task as exception', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const before = await snapshot();

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: 'cmd-pick-short',
        picks: [
          {
            skuCode: SYNTHETIC.skuCode,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku1Qty - 1,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(201);

    expect(response.body.status).toBe('exception');
    expect(response.body.moved).toBe(false);
    expect(response.body.exceptionCode).toBe('pick_shortage');

    const after = await snapshot();
    expect(after.balances).toEqual(before.balances);
    expect(after.pickReservations).toEqual(before.pickReservations);
    expect(after.stockReservations).toEqual(before.stockReservations);
    expect(after.operations).toEqual(before.operations);
    expect(after.pickReservations.every((row) => row.status === 'active')).toBe(true);

    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    expect(current.body.order.status).toBe('reserved');
    expect(current.body.task.status).toBe('exception');
  });

  it('replays the same confirm command without a second movement or allocation consume', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const payload = { commandId: 'cmd-pick-replay', picks: fullPicks() };

    const first = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(payload)
      .expect(201);
    const afterFirst = await snapshot();
    const replay = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(payload)
      .expect(201);

    expect(first.body.replayed).toBe(false);
    expect(replay.body.replayed).toBe(true);
    expect(await snapshot()).toEqual(afterFirst);
    expect(afterFirst.operations.filter((row) => row.type === 'pick')).toHaveLength(2);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku1Qty);
  });

  it('returns 409 when the same confirm commandId is reused with different picks', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const payload = { commandId: 'cmd-pick-replay-mismatch', picks: fullPicks() };

    const first = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(payload)
      .expect(201);
    expect(first.body.replayed).toBe(false);
    const afterFirst = await snapshot();

    const mismatch = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: payload.commandId,
        picks: [
          {
            skuCode: SYNTHETIC.skuCode,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku1Qty - 1,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);

    expect(mismatch.body.error).toBe('command_conflict');
    expect(await snapshot()).toEqual(afterFirst);
    expect(afterFirst.operations.filter((row) => row.type === 'pick')).toHaveLength(2);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku1Qty);

    const replay = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(payload)
      .expect(201);
    expect(replay.body.replayed).toBe(true);
    expect(await snapshot()).toEqual(afterFirst);
  });

  it('returns 409 when a shortage commandId is reused with different picks', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const shortagePayload = {
      commandId: 'cmd-pick-short-mismatch',
      picks: [
        {
          skuCode: SYNTHETIC.skuCode,
          locationCode: SYNTHETIC.pickLocationACode,
          qty: SYNTHETIC.pickOrderSku1Qty - 1,
        },
        {
          skuCode: SYNTHETIC.sku2Code,
          locationCode: SYNTHETIC.pickLocationACode,
          qty: SYNTHETIC.pickOrderSku2Qty,
        },
      ],
    };

    await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(shortagePayload)
      .expect(201);
    const afterShortage = await snapshot();

    const mismatch = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({ commandId: shortagePayload.commandId, picks: fullPicks() })
      .expect(409);
    expect(mismatch.body.error).toBe('command_conflict');
    expect(await snapshot()).toEqual(afterShortage);

    const replay = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(shortagePayload)
      .expect(201);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.status).toBe('exception');
    expect(await snapshot()).toEqual(afterShortage);
  });
});
