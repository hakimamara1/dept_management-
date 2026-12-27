import { apiClient } from '@shared/lib/api-client'
import type {
  AddInvoiceItemInput,
  ApprovedInvoice,
  CreateManualInvoiceInput,
  InvoiceAttachment,
  InvoiceCancelPreview,
  InvoiceReviewItem,
  InvoiceReviewResponse,
  PendingInvoice,
  UpdateInvoiceHeaderInput,
  UpdateInvoiceItemInput
} from '@shared/types/api'

export const invoicesApi = {
  getPending: () => apiClient.get<PendingInvoice[]>('/api/invoices/pending'),
  getApproved: (limit = 100) => apiClient.get<ApprovedInvoice[]>(`/api/invoices/approved?limit=${limit}`),
  getReview: (id: number) => apiClient.get<InvoiceReviewResponse>(`/api/invoices/${id}/review`),

  // Upload the photos of one invoice, in page order — an AI model (Replicate/Gemini) extracts
  // the data server-side, which then lands at Pending Review exactly like
  // the old JSON-paste flow did.
  extract: (files: File[]) => {
    const formData = new FormData()
    files.forEach((file) => formData.append('invoice', file))
    return apiClient.postForm<{ invoiceId: number; status: string }>('/api/invoices/extract', formData)
  },

  // For a supplier's handwritten invoice — typed in directly, no OCR JSON.
  createManual: (data: CreateManualInvoiceInput) =>
    apiClient.post<{ invoiceId: number; status: string }>('/api/invoices/manual', data),
  addAttachments: (invoiceId: number, files: File[]) => {
    const formData = new FormData()
    files.forEach((file) => formData.append('photos', file))
    return apiClient.postForm<InvoiceAttachment[]>(`/api/invoices/${invoiceId}/attachments`, formData)
  },
  deleteAttachment: (invoiceId: number, attachmentId: number) =>
    apiClient.delete<InvoiceAttachment[]>(`/api/invoices/${invoiceId}/attachments/${attachmentId}`),

  // Approve takes no body anymore — matching happens beforehand via the
  // item-editing calls below, the backend just checks everything is resolved.
  approve: (id: number) => apiClient.post<{ success: boolean; invoiceId: number }>(`/api/invoices/${id}/approve`),

  // Approved only — reverses the posted stock, debt and accounting.
  getCancelPreview: (id: number) => apiClient.get<InvoiceCancelPreview>(`/api/invoices/${id}/cancel-preview`),
  cancel: (id: number, reason: string) => apiClient.post<{ success: boolean }>(`/api/invoices/${id}/cancel`, { reason }),

  updateHeader: (invoiceId: number, data: UpdateInvoiceHeaderInput) =>
    apiClient.patch<{ success: boolean }>(`/api/invoices/${invoiceId}/header`, data),
  updateItem: (invoiceId: number, itemId: number, data: UpdateInvoiceItemInput) =>
    apiClient.patch<InvoiceReviewItem>(`/api/invoices/${invoiceId}/items/${itemId}`, data),
  addItem: (invoiceId: number, data: AddInvoiceItemInput) =>
    apiClient.post<InvoiceReviewItem>(`/api/invoices/${invoiceId}/items`, data),
  deleteItem: (invoiceId: number, itemId: number) =>
    apiClient.delete<{ success: boolean }>(`/api/invoices/${invoiceId}/items/${itemId}`),
  updateNotes: (invoiceId: number, notes: string) =>
    apiClient.patch<{ success: boolean }>(`/api/invoices/${invoiceId}/notes`, { notes }),
  updateSupplier: (invoiceId: number, supplierId: number) =>
    apiClient.patch<{ success: boolean }>(`/api/invoices/${invoiceId}/supplier`, { supplierId }),

  // Whole-invoice delete — for one created by mistake. Pending Review only.
  deleteInvoice: (invoiceId: number) => apiClient.delete<{ success: boolean }>(`/api/invoices/${invoiceId}`)
}
