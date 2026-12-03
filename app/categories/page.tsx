import { deactivateCategoryAction, saveCategoryAction } from "@/src/actions/forms";
import { formErrorMessage } from "@/src/actions/error-codes";
import { listCategories } from "@/src/db/repository";

export const dynamic = "force-dynamic";

type Props = {
  searchParams?: { error?: string } | Promise<{ error?: string }>;
};

export default async function CategoriesPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  // Fixed message per code (MEJ-007); the raw query value is never rendered.
  const errorMessage = formErrorMessage(params.error);
  const categories = listCategories(undefined, false);

  return (
    <>
      <section className="page-hero">
        <div>
          <span className="eyebrow">Organization</span>
          <h1>Categories</h1>
          <p className="muted">Organize income and spending.</p>
        </div>
      </section>

      {errorMessage ? <div className="alert" role="alert">{errorMessage}</div> : null}

      <details className="create-panel">
        <summary className="button">Add category</summary>
        <form action={saveCategoryAction} className="panel form-grid">
          <div className="panel-header span-full">
            <div>
              <h2>Add category</h2>

            </div>
          </div>
          <div className="field span-3">
            <label htmlFor="name">Name</label>
            <input id="name" name="name" placeholder="Groceries" required />
          </div>
          <div className="field">
            <label htmlFor="type">Type</label>
            <select id="type" name="type" required>
              <option value="income">Income</option>
              <option value="expense">Expense</option>
            </select>
          </div>
          <button className="button" type="submit">
            Add category
          </button>
        </form>
      </details>

      <section className="section-title">
        <div>
          <h2>Existing categories</h2>

        </div>
      </section>
      <div className="grid category-grid">
        {categories.map((category) => (
          <details className="category-card panel" key={category.id}>
            <summary className="category-summary">
              <span className="category-name">{category.name}</span>
              <span className={`status-pill ${category.type === "income" ? "status-income" : "status-expense"}`}>{category.type}</span>
              {!category.isActive ? <span className="status-pill status-inactive">Inactive</span> : null}
              <span className="category-edit" aria-hidden="true">Edit &#8250;</span>
            </summary>
          <form action={saveCategoryAction} className="form-grid category-form">
            <input type="hidden" name="id" value={category.id} />
            <div className="field span-3">
              <label htmlFor={`name-${category.id}`}>Name</label>
              <input id={`name-${category.id}`} name="name" defaultValue={category.name} required />
            </div>
            <div className="field">
              <label htmlFor={`type-${category.id}`}>Type</label>
              <select id={`type-${category.id}`} name="type" defaultValue={category.type} required>
                <option value="income">Income</option>
                <option value="expense">Expense</option>
              </select>
              <span className={`status-pill ${category.type === "income" ? "status-income" : "status-expense"}`}>
                {category.type}
              </span>
            </div>
            <div className="field">
              <label>Status</label>
              <span className={`status-pill ${category.isActive ? "status-ok" : "status-inactive"}`}>
                {category.isActive ? "Active" : "Inactive"}
              </span>
            </div>
            <button className="button" type="submit">
              Save
            </button>
            {category.isActive ? (
              <details className="confirm-action"><summary className="button button-danger">Deactivate</summary><div><p>Deactivate this category?</p><button className="button button-danger" formAction={deactivateCategoryAction} type="submit">Confirm deactivation</button></div></details>
            ) : null}
          </form>
          </details>
        ))}
      </div>
    </>
  );
}
