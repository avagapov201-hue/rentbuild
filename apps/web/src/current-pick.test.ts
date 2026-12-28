import { describe, expect, it } from 'vitest';
import {
  allocationSignature,
  confirmPayloadFingerprint,
  findShortageLines,
  flattenPickAllocations,
  interpretPickConfirmResponse,
  parsePositiveQty,
  shortageConfirmLabel,
  validateCellStep,
  validateQtyStep,
  validateSkuStep,
} from './current-pick';

const target = {
  skuCode: 'SKU-TEST-001',
  skuName: 'Тестовый товар',
  locationCode: 'LOC-PICK-A',
  qty: 4,
};

describe('current pick flow helpers', () => {
  it('flattens server allocations without inventing extra rows', () => {
    const targets = flattenPickAllocations([
      {
        sku: { code: 'SKU-TEST-001', name: 'Тестовый товар' },
        requestedQty: 4,
        reservedQty: 4,
        allocations: [{ locationCode: 'LOC-PICK-A', qty: 4 }],
      },
      {
        sku: { code: 'SKU-TEST-002', name: 'Тестовый товар 2' },
        requestedQty: 2,
        reservedQty: 2,
        allocations: [{ locationCode: 'LOC-PICK-C', qty: 2 }],
      },
    ]);

    expect(targets).toEqual([
      {
        skuCode: 'SKU-TEST-001',
        skuName: 'Тестовый товар',
        locationCode: 'LOC-PICK-A',
        qty: 4,
      },
      {
        skuCode: 'SKU-TEST-002',
        skuName: 'Тестовый товар 2',
        locationCode: 'LOC-PICK-C',
        qty: 2,
      },
    ]);
    expect(allocationSignature(targets)).toBe('SKU-TEST-001:LOC-PICK-A:4|SKU-TEST-002:LOC-PICK-C:2');
  });

  it('keeps the current step when the cell or SKU code is wrong', () => {
    expect(validateCellStep('LOC-STORAGE-A', target)).toContain('Ожидалась LOC-PICK-A');
    expect(validateSkuStep('SKU-TEST-002', target)).toContain('Ожидался SKU-TEST-001');
    expect(validateCellStep('LOC-PICK-A', target)).toBeNull();
    expect(validateSkuStep('SKU-TEST-001', target)).toBeNull();
  });

  it('allows a positive short quantity and still rejects zero, fraction and over-pick', () => {
    expect(parsePositiveQty('0')).toBeNull();
    expect(parsePositiveQty('1.5')).toBeNull();
    expect(validateQtyStep('0', target)).toContain('целым числом больше нуля');
    expect(validateQtyStep('1.5', target)).toContain('целым числом больше нуля');
    expect(validateQtyStep('5', target)).toContain('Over-pick');
    expect(validateQtyStep('3', target)).toBeNull();
    expect(validateQtyStep('4', target)).toBeNull();
  });

  it('builds the explicit shortage confirmation from the actual count', () => {
    const lines = findShortageLines(
      [{ skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 3 }],
      [target],
    );
    expect(lines).toEqual([
      {
        skuCode: 'SKU-TEST-001',
        locationCode: 'LOC-PICK-A',
        qty: 3,
        allocationQty: 4,
      },
    ]);
    expect(shortageConfirmLabel(3, 4)).toBe('Сообщить о недоборе: 3 из 4');
  });

  it('treats shortage as reported only after exception and never as full movement', () => {
    const shortageLines = [
      {
        skuCode: 'SKU-TEST-001',
        locationCode: 'LOC-PICK-A',
        qty: 3,
        allocationQty: 4,
      },
    ];

    expect(
      interpretPickConfirmResponse(
        { status: 'ready_to_pack', moved: true },
        [],
      ),
    ).toEqual({ kind: 'full' });

    const reported = interpretPickConfirmResponse(
      {
        status: 'exception',
        moved: false,
        exceptionCode: 'pick_shortage',
        exceptionMessage:
          'Недобор: строка отклонена целиком, резерв сохранён, задание переведено в исключение.',
      },
      shortageLines,
    );
    expect(reported.kind).toBe('shortage');
    if (reported.kind === 'shortage') {
      expect(reported.message).toContain('Недобор сообщён: 3 из 4');
      expect(reported.message).toContain('движение проблемной строки не проведено');
      expect(reported.message).toContain('резерв активен');
      expect(reported.message).not.toContain('Полный отбор проведён');
    }

    const uncertain = interpretPickConfirmResponse(
      { status: 'reserved', moved: false },
      shortageLines,
    );
    expect(uncertain.kind).toBe('stopped');
    if (uncertain.kind === 'stopped') {
      expect(uncertain.message).toContain('Успех не объявлен');
    }
  });

  it('confirms exact pick_shortage with moved false or true and rejects missing or invalid fields', () => {
    const shortageLines = [
      {
        skuCode: 'SKU-TEST-001',
        locationCode: 'LOC-PICK-A',
        qty: 3,
        allocationQty: 4,
      },
    ];

    const reportedUnmoved = interpretPickConfirmResponse(
      {
        status: 'exception',
        moved: false,
        exceptionCode: 'pick_shortage',
        exceptionMessage:
          'Недобор: строка отклонена целиком, резерв сохранён, задание переведено в исключение.',
      },
      shortageLines,
    );
    expect(reportedUnmoved.kind).toBe('shortage');
    if (reportedUnmoved.kind === 'shortage') {
      expect(reportedUnmoved.message).toContain('Недобор сообщён: 3 из 4');
      expect(reportedUnmoved.message).toContain('движение проблемной строки не проведено');
      expect(reportedUnmoved.message).toContain('резерв активен');
      expect(reportedUnmoved.message).not.toContain('Полный отбор проведён');
    }

    const reportedWithPriorMove = interpretPickConfirmResponse(
      {
        status: 'exception',
        moved: true,
        exceptionCode: 'pick_shortage',
        exceptionMessage:
          'Недобор: строка отклонена целиком, резерв сохранён, задание переведено в исключение.',
      },
      shortageLines,
    );
    expect(reportedWithPriorMove.kind).toBe('shortage');
    if (reportedWithPriorMove.kind === 'shortage') {
      expect(reportedWithPriorMove.message).toContain('Недобор сообщён: 3 из 4');
      expect(reportedWithPriorMove.message).toContain(
        'Ранее целые строки проведены сервером. Движение проблемной строки не проведено.',
      );
      expect(reportedWithPriorMove.message).toContain('резерв активен');
      expect(reportedWithPriorMove.message).not.toContain('Полный отбор проведён');
    }

    const rejectedCases = [
      { status: 'exception', moved: false },
      { status: 'exception', moved: false, exceptionCode: null },
      { status: 'exception', moved: false, exceptionCode: 'other_exception' },
      { status: 'exception', exceptionCode: 'pick_shortage' },
      { status: 'exception', moved: 'true', exceptionCode: 'pick_shortage' },
      { status: 'exception', moved: 1, exceptionCode: 'pick_shortage' },
    ];

    for (const result of rejectedCases) {
      const interpreted = interpretPickConfirmResponse(result, shortageLines);
      expect(interpreted.kind).toBe('stopped');
      if (interpreted.kind === 'stopped') {
        expect(interpreted.message).not.toContain('Недобор сообщён');
        expect(interpreted.message).not.toContain('резерв активен');
      }
    }
  });

  it('fingerprints confirm payload independently of input order', () => {
    const left = confirmPayloadFingerprint([
      { skuCode: 'SKU-TEST-002', locationCode: 'LOC-PICK-C', qty: 2 },
      { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 4 },
    ]);
    const right = confirmPayloadFingerprint([
      { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 4 },
      { skuCode: 'SKU-TEST-002', locationCode: 'LOC-PICK-C', qty: 2 },
    ]);
    expect(left).toBe(right);
    expect(
      confirmPayloadFingerprint([
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 3 },
      ]),
    ).not.toBe(
      confirmPayloadFingerprint([
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 4 },
      ]),
    );
  });
});
