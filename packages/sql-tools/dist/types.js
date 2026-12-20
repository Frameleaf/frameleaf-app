// ---------------------------------------------------------------------------
// Connection & Postgres options
// ---------------------------------------------------------------------------
export var DatabaseSslMode;
(function (DatabaseSslMode) {
    DatabaseSslMode["Disable"] = "disable";
    DatabaseSslMode["Allow"] = "allow";
    DatabaseSslMode["Prefer"] = "prefer";
    DatabaseSslMode["Require"] = "require";
    DatabaseSslMode["VerifyFull"] = "verify-full";
})(DatabaseSslMode || (DatabaseSslMode = {}));
// ---------------------------------------------------------------------------
// Schema model definitions
// ---------------------------------------------------------------------------
export var ConstraintType;
(function (ConstraintType) {
    ConstraintType["PRIMARY_KEY"] = "primary-key";
    ConstraintType["FOREIGN_KEY"] = "foreign-key";
    ConstraintType["UNIQUE"] = "unique";
    ConstraintType["CHECK"] = "check";
})(ConstraintType || (ConstraintType = {}));
export var ActionType;
(function (ActionType) {
    ActionType["NO_ACTION"] = "NO ACTION";
    ActionType["RESTRICT"] = "RESTRICT";
    ActionType["CASCADE"] = "CASCADE";
    ActionType["SET_NULL"] = "SET NULL";
    ActionType["SET_DEFAULT"] = "SET DEFAULT";
})(ActionType || (ActionType = {}));
// ---------------------------------------------------------------------------
// Schema diff types
// ---------------------------------------------------------------------------
export var Reason;
(function (Reason) {
    Reason["MissingInSource"] = "missing in source";
    Reason["MissingInTarget"] = "missing in target";
    Reason["Rename"] = "name has changed";
})(Reason || (Reason = {}));
