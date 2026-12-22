import { api } from './api';
import type { AnyChangeRequest } from './approvalText';

export * from './approvalText';

export const getPendingChanges = () => api<{ changeRequests: AnyChangeRequest[] }>('GET', '/change-requests?status=pending&limit=500');
export const getRecentChanges = () => api<{ changeRequests: AnyChangeRequest[] }>('GET', '/change-requests?status=all&limit=50');
