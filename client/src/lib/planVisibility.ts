import { createContext } from "react";

/**
 * False while the Transfer section is off screen. A plan reads every record of every table, which
 * takes seconds for large tables and keeps the server from answering anything else (the Data tab
 * would freeze), so panels wait with it until the user scrolls there.
 */
export const PlanVisibleContext = createContext(true);
