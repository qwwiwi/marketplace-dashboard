'use client';

// Error boundary of the cabinet: a generic message, no details of the failure.
export default function CabinetError({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="notice error" role="alert">
      <p>Не удалось выполнить действие или загрузить данные. Попробуйте ещё раз.</p>
      <p>
        <button type="button" className="btn secondary" onClick={() => reset()}>
          Повторить
        </button>
      </p>
    </div>
  );
}
