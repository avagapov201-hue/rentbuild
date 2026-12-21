import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../app.module';
import { DatabaseService } from '../db/database.service';
import { SYNTHETIC } from '../db/ids';

describe('inbound receive and putaway', () => {
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL is required for PostgreSQL integration tests');
    }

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
    await app.close();
  });

  async function stockByLocation(): Promise<Record<string, number>> {
    const response = await request(app.getHttpServer()).get('/stock').expect(200);
    return Object.fromEntries(
      response.body.items.map((item: { locationCode: string; qty: number }) => [
        item.locationCode,
        item.qty,
      ]),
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
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': 0,
    });
    const journal = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journal.body.items).toHaveLength(0);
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
      'LOC-RECEIVING': 0,
      'LOC-STORAGE-A': SYNTHETIC.expectedQty,
    });
    const journal = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journal.body.items).toHaveLength(2);
    const current = await request(app.getHttpServer()).get('/inbound-shipments/current').expect(200);
    expect(current.body.shipment.status).toBe('putaway_complete');
  });
});
