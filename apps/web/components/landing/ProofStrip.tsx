import s from './Landing.module.css';

export interface ProofRow {
  measure: string;
  gemel: string;
  control: string;
  how: string;
}

/** Measured against two plain pools: the comparison table, below the hero band. */
export function ProofStrip({ rows, note }: { rows: ProofRow[]; note: string }) {
  return (
    <section className={s.section} id="measured" aria-labelledby="measured-title" data-reveal>
      <div className={s.head}>
        <h2 id="measured-title" className={s.h2}>
          Measured, not promised
        </h2>
        <p className={s.intro}>{note}</p>
      </div>
      <div className={s.tableWrap}>
        <table className={s.table}>
          <thead>
            <tr>
              <th scope="col">Measure</th>
              <th scope="col">Gemel</th>
              <th scope="col">Two plain pools</th>
              <th scope="col">How</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.measure}>
                <th scope="row">{r.measure}</th>
                <td className={s.num}>{r.gemel}</td>
                <td className={s.num}>{r.control}</td>
                <td className={s.how}>{r.how}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
