export function isActiveDiscoveryStatus(status) {
  return status === 'running' || status === 'cancelling';
}

export function isTerminalDiscoveryStatus(status) {
  return status === 'completed' || status === 'cancelled' || status === 'failed';
}

export function getActiveDiscoveryJob(jobs) {
  if (!Array.isArray(jobs)) return null;
  return jobs.find(job => isActiveDiscoveryStatus(job.status)) || null;
}
