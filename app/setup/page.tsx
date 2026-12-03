import { saveCurrencySettingsAction } from "@/src/actions/forms";
import { formErrorMessage } from "@/src/actions/error-codes";
import { getBaseCurrency, listCurrencies } from "@/src/db/repository";

export const dynamic = "force-dynamic";

type Props = {
  searchParams?: { error?: string } | Promise<{ error?: string }>;
};

export default async function SetupPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  // Fixed message per code (MEJ-007); the raw query value is never rendered.
  const errorMessage = formErrorMessage(params.error);
  const currencies = listCurrencies();
  const baseCurrency = getBaseCurrency();

  return (
    <>
      <section className="page-hero">
        <div>
          <span className="eyebrow">Configuration</span>
          <h1>Setup</h1>
          <p className="muted">Manage currencies and preferences.</p>
        </div>
      </section>

      {errorMessage ? <div className="alert" role="alert">{errorMessage}</div> : null}

      <form action={saveCurrencySettingsAction} className="panel form-grid">
        <div className="panel-header span-full">
          <div>
            <h2>Currency settings</h2>
            <p className="muted">Choose your base currency or add another.</p>
          </div>
        </div>
        <div className="field span-2">
          <label htmlFor="baseCurrency">Base currency</label>
          <select id="baseCurrency" name="baseCurrency" defaultValue={baseCurrency.code} required>
            {currencies.map((currency) => (
              <option key={currency.code} value={currency.code}>
                {currency.code} - {currency.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="newCode">New code</label>
          <input id="newCode" name="newCode" maxLength={3} pattern="[A-Za-z]{3}" placeholder="GBP" />
        </div>
        <div className="field">
          <label htmlFor="newName">New name</label>
          <input id="newName" name="newName" maxLength={64} placeholder="Pound Sterling" />
        </div>
        <div className="field">
          <label htmlFor="newSymbol">New symbol</label>
          <input id="newSymbol" name="newSymbol" maxLength={8} placeholder="£" />
        </div>
        <div className="field">
          <label htmlFor="newMinorUnit">Minor unit</label>
          <input id="newMinorUnit" name="newMinorUnit" type="number" min="0" max="6" step="1" defaultValue="2" />
        </div>
        <button className="button" type="submit">
          Save setup
        </button>
      </form>

      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>Currencies</h2>
            <p className="muted">Currencies available in forms and display stacks.</p>
          </div>
        </div>
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Scrollable table"><table className="table">
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th>Symbol</th>
              <th>Minor unit</th>
              <th>Base</th>
            </tr>
          </thead>
          <tbody>
            {currencies.map((currency) => (
              <tr key={currency.code}>
                <td>{currency.code}</td>
                <td>{currency.name}</td>
                <td>{currency.symbol}</td>
                <td>{currency.minorUnit}</td>
                <td>
                  {currency.isBase ? <span className="status-pill status-ok">Base</span> : <span className="status-pill status-muted">Display</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>

    </>
  );
}
