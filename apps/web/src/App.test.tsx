import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import App from './App';

describe('App', () => {
  it('renders the RentBuild operator shell', () => {
    const markup = renderToStaticMarkup(<App />);
    expect(markup).toContain('RentBuild');
    expect(markup).toContain('Тестовая приёмка, размещение, резерв и пополнение отбора');
    expect(markup).toContain('Тестовый заказ');
    expect(markup).toContain('Отбор FBS-заказа');
    expect(markup).toContain('Синтетические данные стенда');
    expect(markup).toContain('Пополнение ячейки отбора');
    expect(markup).toContain('Остаток по локациям');
    expect(markup).toContain('Журнал подтверждённых операций');
  });
});
