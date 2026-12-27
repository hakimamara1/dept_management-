import { useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { CreateSupplierDialog } from '@modules/suppliers'
import { Button } from '@shared/components/ui/button'
import { Card, CardContent } from '@shared/components/ui/card'
import { Input } from '@shared/components/ui/input'
import { Label } from '@shared/components/ui/label'
import { SupplierPicker, type PickedSupplier } from '@shared/components/SupplierPicker'
import type { InvoiceReviewHeader, UpdateInvoiceHeaderInput } from '@shared/types/api'
import { useUpdateInvoiceHeader } from '../hooks/useInvoiceMutations'

interface InvoiceHeaderEditorProps {
  invoice: InvoiceReviewHeader
  numberMissing: boolean
  dateMissing: boolean
}

/**
 * Corrects number/date/supplier while Pending Review. A value the AI
 * couldn't read starts empty instead of showing its stand-in, and only
 * fields the user actually filled in are sent — so saving a number can't
 * silently confirm a date nobody checked.
 *
 * Give it a `key` that changes with the saved values, so it restarts from
 * them after each save.
 */
export function InvoiceHeaderEditor({ invoice, numberMissing, dateMissing }: InvoiceHeaderEditorProps) {
  const savedNumber = numberMissing ? '' : invoice.invoice_number
  const savedDate = dateMissing ? '' : invoice.invoice_date
  const [number, setNumber] = useState(savedNumber)
  const [date, setDate] = useState(savedDate)
  const [supplier, setSupplier] = useState<PickedSupplier | null>(
    invoice.supplier_id != null ? { id: invoice.supplier_id, name: invoice.supplier_name ?? '' } : null
  )
  const updateHeader = useUpdateInvoiceHeader(invoice.id)

  const changes: UpdateInvoiceHeaderInput = {}
  if (number.trim() && number.trim() !== savedNumber) changes.invoiceNumber = number.trim()
  if (date && date !== savedDate) changes.invoiceDate = date
  if (supplier && supplier.id !== invoice.supplier_id) changes.supplierId = supplier.id
  const hasChanges = Object.keys(changes).length > 0

  return (
    <Card className="mb-6 print:hidden">
      <CardContent className="p-5">
        <div className="mb-3 text-sm font-medium">تصحيح بيانات الفاتورة</div>
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="grid content-start gap-2">
            <Label htmlFor="header-number">رقم الفاتورة</Label>
            <Input
              id="header-number"
              value={number}
              placeholder={invoice.invoice_number}
              onChange={(e) => setNumber(e.target.value)}
            />
            {numberMissing && <FieldWarning>رقم مؤقت — اكتب الرقم الصحيح إن وُجد</FieldWarning>}
          </div>
          <div className="grid content-start gap-2">
            <Label htmlFor="header-date">تاريخ الفاتورة</Label>
            <Input id="header-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            {dateMissing && <FieldWarning>التاريخ مطلوب قبل الاعتماد</FieldWarning>}
          </div>
          <div className="grid content-start gap-2">
            <Label>المورد</Label>
            <SupplierPicker value={supplier} onChange={setSupplier} />
            {invoice.supplier_id == null && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldWarning>المورد مطلوب قبل الاعتماد</FieldWarning>
                <CreateSupplierDialog />
              </div>
            )}
          </div>
        </div>
        {hasChanges && (
          <div className="mt-4 flex justify-end">
            <Button type="button" size="sm" disabled={updateHeader.isPending} onClick={() => updateHeader.mutate(changes)}>
              {updateHeader.isPending ? 'جاري الحفظ...' : 'حفظ التصحيح'}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function FieldWarning({ children }: { children: string }) {
  return (
    <p className="flex items-center gap-1 text-xs text-warning">
      <AlertTriangle className="size-3.5 shrink-0" />
      {children}
    </p>
  )
}
