export const getConnector = () => null;
export const isConfigured = () => false;
export const notConfigured = (name, requires = []) => ({
  status: "not_configured",
  connector: name,
  reason: `connector_not_included_in_open_core:${name}`,
  requires,
});
