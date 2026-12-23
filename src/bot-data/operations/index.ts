// Registers every bot-data operation group. Imported once by bot-data-connection.ts for its side effects.
import "./frontier.js";
import "./calls.js";
import "./executions.js";
import "./deaths.js";
import "./places.js";
import "./chest-grants.js";
import "./notes.js";
import "./setup.js";
import "./queries.js";
// The knowledge and action-catalog setup operations live beside their builders, outside this folder (setup.ts is another task's file).
import "../minecraft-knowledge.js";
import "../peer-regions.js";
import "../sql-query.js";
