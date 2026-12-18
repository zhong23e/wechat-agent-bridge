// Privacy-safe owner lookup for clients selecting a default recipient.
const ownerIdPattern = /^[A-Za-z0-9_.@-]{1,128}$/;

export function relayOwnerId(value) {
  return typeof value === 'string' && value.trim() === value && ownerIdPattern.test(value) ? value : '';
}

export function requireRelayOwner(response) {
  const data = response?.data;
  if (response?.status === 401) throw new Error('relay_unauthorized');
  if (response?.status !== 200 || data?.ok !== true || typeof data.logged_in !== 'boolean') {
    throw new Error('relay_identity_unavailable');
  }
  if (!data.logged_in) throw new Error('not_logged_in');
  const owner = relayOwnerId(data.owner_user_id);
  if (!owner) throw new Error('missing_to_user_id');
  return owner;
}
