import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./types";

const STEP_DESCRIPTOR = [
  "data:0009_merge_expense_groups_into_categories:v1",
  "1.scan_active_expense_groups_ordered_by_user_id_and_id",
  "2.normalize_nfc_collapse_ws_lowercase_skip_empty_and_general",
  "3.skip_if_active_expense_category_exists_for_user",
  "4.reactivate_oldest_inactive_expense_category_if_matching_for_user",
  "5.insert_new_expense_category_preserving_other_9999_and_pre_sort_order_legacy_zeros"
].join("\n");

function normalizeNameKey(name: string): { trimmed: string; key: string } {
  const trimmed = name.trim();
  const key = trimmed.normalize("NFC").replace(/\s+/g, " ").toLowerCase();
  return { trimmed, key };
}

type UserCategoryState = {
  activeKeys: Set<string>;
  inactiveByKey: Map<string, number>;
  preserveLegacyZeros: boolean;
  nextSortOrder: number;
};

function mergeExpenseGroupsIntoCategories(db: DatabaseSync): void {
  const now = new Date().toISOString();
  const groups = db
    .prepare("SELECT id, user_id, name, created_at FROM expense_groups WHERE is_active = 1 ORDER BY user_id, id")
    .all() as Array<{ id: number; user_id: string; name: string; created_at: string }>;

  if (groups.length === 0) return;

  const selectExpenseCategories = db.prepare(
    "SELECT id, name, is_active, sort_order FROM categories WHERE user_id = ? AND type = 'expense' ORDER BY id"
  );
  const selectCategorySortStats = db.prepare(
    "SELECT COUNT(*) AS total, COUNT(CASE WHEN sort_order != 0 THEN 1 END) AS assigned FROM categories WHERE user_id = ?"
  );
  const reactivateCategory = db.prepare("UPDATE categories SET is_active = 1 WHERE id = ?");
  const insertCategory = db.prepare(
    "INSERT INTO categories (user_id, name, type, is_active, sort_order, created_at) VALUES (?, ?, 'expense', 1, ?, ?)"
  );

  const stateByUser = new Map<string, UserCategoryState>();

  function getUserState(userId: string): UserCategoryState {
    const existing = stateByUser.get(userId);
    if (existing) return existing;

    const expenseCategories = selectExpenseCategories.all(userId) as Array<{
      id: number;
      name: string;
      is_active: number;
      sort_order: number;
    }>;
    const stats = selectCategorySortStats.get(userId) as { total: number; assigned: number };

    const activeKeys = new Set<string>();
    const inactiveByKey = new Map<string, number>();
    let maxSortOrder = -1;

    for (const cat of expenseCategories) {
      const { key } = normalizeNameKey(cat.name);
      if (cat.is_active === 1) {
        activeKeys.add(key);
      } else if (!inactiveByKey.has(key)) {
        inactiveByKey.set(key, cat.id);
      }
      if (cat.sort_order < 9999 && cat.sort_order > maxSortOrder) {
        maxSortOrder = cat.sort_order;
      }
    }

    const state: UserCategoryState = {
      activeKeys,
      inactiveByKey,
      preserveLegacyZeros: stats.total > 0 && stats.assigned === 0,
      nextSortOrder: maxSortOrder + 1
    };
    stateByUser.set(userId, state);
    return state;
  }

  for (const group of groups) {
    const { trimmed, key } = normalizeNameKey(group.name);
    if (trimmed === "" || key === "general") continue;

    const userState = getUserState(group.user_id);
    if (userState.activeKeys.has(key)) continue;

    const inactiveId = userState.inactiveByKey.get(key);
    if (inactiveId !== undefined) {
      reactivateCategory.run(inactiveId);
      userState.activeKeys.add(key);
      userState.inactiveByKey.delete(key);
      continue;
    }

    let sortOrder: number;
    if (key === "other") {
      sortOrder = 9999;
    } else if (userState.preserveLegacyZeros) {
      sortOrder = 0;
    } else {
      sortOrder = Math.min(userState.nextSortOrder, 9998);
      userState.nextSortOrder += 1;
    }

    insertCategory.run(group.user_id, trimmed, sortOrder, group.created_at || now);
    userState.activeKeys.add(key);
  }
}

export const mergeExpenseGroupsIntoCategoriesMigration: Migration = {
  version: 9,
  name: "0009_merge_expense_groups_into_categories",
  mode: "transaction",
  source: STEP_DESCRIPTOR,
  up(db) {
    mergeExpenseGroupsIntoCategories(db);
  }
};
