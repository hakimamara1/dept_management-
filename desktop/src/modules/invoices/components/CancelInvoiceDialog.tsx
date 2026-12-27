import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, Ban } from 'lucide-react'
import { Button } from '@shared/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@shared/components/ui/dialog'
import { Input } from '@shared/components/ui/input'
import { Label } from '@shared/components/ui/label'
import { ErrorState } from '@shared/components/ErrorState'
import { LoadingState } from '@shared/components/LoadingState'
import { formatCurrency } from '@shared/lib/format'
import { useCancelInvoice } from '../hooks/useInvoiceMutations'
import { invoicesApi } from '../services/invoices.api'

/** Shows exactly what cancelling an approved invoice will change, then asks for a reason. */
export function CancelInvoiceDialog({ invoiceId }: { invoiceId: number }) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const cancelInvoice = useCancelInvoice(invoiceId)
  const preview = useQuery({
    queryKey: ['invoices', 'cancel-preview', invoiceId],
    queryFn: () => invoicesApi.getCancelPreview(invoiceId),
    enabled: open,
    // The balances shown must be the current ones, never a cached copy.
    staleTime: 0,
    gcTime: 0
  })
  const data = preview.data
  const blocked = !data || data.insufficientStock.length > 0

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" className="text-destructive hover:text-destructive">
          <Ban className="size-4" />
          إلغاء الفاتورة المعتمدة
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>إلغاء الفاتورة المعتمدة</DialogTitle>
          <DialogDescription>
            تبقى الفاتورة محفوظة بحالة «ملغاة»، وتُسجَّل قيود عكسية للدين والمخزون والمحاسبة. لا يمكن التراجع عن الإلغاء.
          </DialogDescription>
        </DialogHeader>

        {preview.isLoading && <LoadingState rows={3} />}
        {preview.error && <ErrorState message={preview.error.message} onRetry={() => preview.refetch()} />}

        {data && (
          <div className="grid gap-4 text-sm">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-border p-4">
              <dt className="text-muted-foreground">الفاتورة</dt>
              <dd className="font-semibold">#{data.invoiceNumber}</dd>
              <dt className="text-muted-foreground">المورد</dt>
              <dd className="font-semibold">{data.supplierName}</dd>
              <dt className="text-muted-foreground">الدين الحالي</dt>
              <dd className="tabular-nums">{formatCurrency(data.debtBefore)}</dd>
              <dt className="text-muted-foreground">مبلغ الفاتورة</dt>
              <dd className="tabular-nums text-destructive">- {formatCurrency(data.amount)}</dd>
              <dt className="text-muted-foreground">الدين بعد الإلغاء</dt>
              <dd className="tabular-nums font-semibold">{formatCurrency(data.debtAfter)}</dd>
              <dt className="text-muted-foreground">المخزون</dt>
              <dd>تُخصم كميات الفاتورة من {data.productCount} منتج</dd>
            </dl>

            {data.debtAdjustments.length > 0 && (
              <Warning>
                سُجلت تسوية يدوية على دين هذا المورد بعد اعتماد الفاتورة:{' '}
                {data.debtAdjustments.map((a) => `${formatCurrency(a.amount)} (${a.description ?? '—'})`).join('، ')}. إذا كانت
                تصحيحاً لهذه الفاتورة نفسها، فسيُخصم المبلغ مرتين.
              </Warning>
            )}
            {data.stockAdjustments.length > 0 && (
              <Warning>
                عُدّل المخزون يدوياً بعد اعتماد الفاتورة للمنتجات: {data.stockAdjustments.join('، ')}. راجع كمياتها بعد الإلغاء.
              </Warning>
            )}
            {data.insufficientStock.length > 0 && (
              <Warning>
                لا يمكن الإلغاء — المخزون الحالي أقل من كمية الفاتورة: {data.insufficientStock.map((p) => p.name).join('، ')}
              </Warning>
            )}

            <div className="grid gap-2">
              <Label htmlFor="cancel-reason">سبب الإلغاء *</Label>
              <Input
                id="cancel-reason"
                value={reason}
                placeholder="مثال: فاتورة مكررة"
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
            رجوع
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={blocked || !reason.trim() || cancelInvoice.isPending}
            onClick={() => cancelInvoice.mutate(reason.trim(), { onSuccess: () => setOpen(false) })}
          >
            {cancelInvoice.isPending ? 'جاري الإلغاء...' : 'تأكيد الإلغاء'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg bg-warning/10 p-3 text-xs text-warning">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </div>
  )
}
