import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import CurrentPickFlow from './CurrentPickFlow';

const pickData = {
  packLocation: { code: 'PACK-01', name: 'Упаковка PACK-01' },
  pickable: true,
  order: {
    id: 'order-1',
    code: 'FBS-PICK-001',
    status: 'reserved',
    lines: [
      {
        sku: { code: 'SKU-TEST-001', name: 'Тестовый товар' },
        requestedQty: 4,
        reservedQty: 4,
        allocations: [{ locationCode: 'LOC-PICK-A', qty: 4 }],
      },
    ],
  },
  task: {
    id: 'task-1',
    status: 'open',
    exceptionMessage: null,
  },
};

describe('CurrentPickFlow', () => {
  it('starts with the cell step and does not claim a posted movement', () => {
    const markup = renderToStaticMarkup(
      <CurrentPickFlow
        pickData={pickData}
        busy={false}
        onReserve={async () => undefined}
        onConfirm={async () => ({ ok: true, outcome: 'full' })}
      />,
    );

    expect(markup).toContain('FBS-PICK-001');
    expect(markup).toContain('Шаг: Ячейка');
    expect(markup).toContain('Ожидаемая ячейка');
    expect(markup).toContain('LOC-PICK-A');
    expect(markup).toContain('Движение по строке');
    expect(markup).toContain('не проведено');
    expect(markup).toContain('Код ячейки');
    expect(markup).not.toContain('Подтвердить полный отбор');
    expect(markup).not.toContain('Готов к упаковке');
    expect(markup).not.toContain('Сообщить о недоборе');
  });

  it('shows a server exception without offering resolve, pack or a new confirm', () => {
    const markup = renderToStaticMarkup(
      <CurrentPickFlow
        pickData={{
          ...pickData,
          pickable: false,
          task: {
            id: 'task-1',
            status: 'exception',
            exceptionMessage:
              'Недобор: строка отклонена целиком, резерв сохранён, задание переведено в исключение.',
          },
        }}
        busy={false}
        onReserve={async () => undefined}
        onConfirm={async () => ({ ok: true, outcome: 'full' })}
      />,
    );

    expect(markup).toContain('Недобор: строка отклонена целиком');
    expect(markup).toContain('Детали недобора и история строк недоступны после обновления.');
    expect(markup).toContain('Упаковка и отгрузка в этом срезе недоступны.');
    expect(markup).not.toContain('Разрешить');
    expect(markup).not.toContain('Подтвердить упаковку');
    expect(markup).not.toContain('Подтвердить полный отбор');
    expect(markup).not.toContain('Сообщить о недоборе');
    expect(markup).not.toContain('3 из 4');
  });
});
