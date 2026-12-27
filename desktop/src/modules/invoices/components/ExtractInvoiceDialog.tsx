import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChevronLeft, ChevronRight, ImagePlus, Upload, X } from 'lucide-react'
import { toast } from 'sonner'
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
import { useI18n } from '@shared/lib/i18n'
import { useExtractInvoice } from '../hooks/useInvoiceMutations'

// Same limits as the backend's /extract route.
const MAX_PHOTOS = 3
const MAX_PHOTO_MB = 7

interface Photo {
  file: File
  url: string
}

/**
 * Upload 1–3 photos of one invoice, in page order — an AI model
 * (Replicate/Gemini) reads them together server-side (see
 * aiExtractionService.js) into a single invoice at Pending Review, which
 * then opens for review.
 */
export function ExtractInvoiceDialog() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [photos, setPhotos] = useState<Photo[]>([])
  const inputRef = useRef<HTMLInputElement>(null)
  const extractInvoice = useExtractInvoice()
  const isPending = extractInvoice.isPending

  // Release preview URLs still alive when the page closes.
  const photosRef = useRef(photos)
  photosRef.current = photos
  useEffect(() => () => photosRef.current.forEach((p) => URL.revokeObjectURL(p.url)), [])

  function clearPhotos() {
    photos.forEach((p) => URL.revokeObjectURL(p.url))
    setPhotos([])
  }

  function handleOpenChange(next: boolean) {
    // Closing mid-extraction would hide the result of a paid AI call.
    if (isPending) return
    setOpen(next)
    if (!next) clearPhotos()
  }

  function handleFilesSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(e.target.files ?? [])
    e.target.value = '' // lets the same file be picked again after removing it

    const accepted = selected.filter((f) => f.type.startsWith('image/') && f.size <= MAX_PHOTO_MB * 1024 * 1024)
    if (accepted.length < selected.length) {
      toast.error(`اختر صوراً فقط، بحجم لا يتجاوز ${MAX_PHOTO_MB} ميغابايت للصورة`)
    }
    const free = MAX_PHOTOS - photos.length
    if (accepted.length > free) {
      toast.error(`يمكن رفع ${MAX_PHOTOS} صور كحد أقصى لكل فاتورة`)
    }
    setPhotos([...photos, ...accepted.slice(0, free).map((file) => ({ file, url: URL.createObjectURL(file) }))])
  }

  function removePhoto(index: number) {
    URL.revokeObjectURL(photos[index].url)
    setPhotos(photos.filter((_, i) => i !== index))
  }

  function swapWithNext(index: number) {
    const next = [...photos]
    ;[next[index], next[index + 1]] = [next[index + 1], next[index]]
    setPhotos(next)
  }

  function handleSubmit() {
    extractInvoice.mutate(
      photos.map((p) => p.file),
      {
        onSuccess: (result) => {
          setOpen(false)
          clearPhotos()
          navigate(`/invoices/${result.invoiceId}/review`)
        }
      }
    )
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button size="sm">
          <Upload className="size-4" />
          {t('invoices.submitInvoice')}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('invoices.submitInvoice')}</DialogTitle>
          <DialogDescription>
            اختر من صورة إلى {MAX_PHOTOS} صور لنفس الفاتورة، مرتبة حسب الصفحات — الذكاء الاصطناعي يستخرج البيانات في فاتورة
            واحدة جاهزة للمراجعة.
          </DialogDescription>
        </DialogHeader>

        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          aria-label="صور الفاتورة"
          onChange={handleFilesSelected}
        />

        <div className="grid grid-cols-3 gap-3">
          {photos.map((photo, index) => (
            <div key={photo.url} className="overflow-hidden rounded-md border border-border">
              <img src={photo.url} alt={`صفحة ${index + 1}`} className="h-32 w-full bg-muted object-cover" />
              <div className="flex items-center justify-between px-1 py-1">
                {/* RTL: the previous page is on the right */}
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-6"
                  title="تقديم الصفحة"
                  disabled={isPending || index === 0}
                  onClick={() => swapWithNext(index - 1)}
                >
                  <ChevronRight className="size-3.5" />
                </Button>
                <span className="text-xs text-muted-foreground">صفحة {index + 1}</span>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-6"
                  title="تأخير الصفحة"
                  disabled={isPending || index === photos.length - 1}
                  onClick={() => swapWithNext(index)}
                >
                  <ChevronLeft className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-6 text-destructive hover:text-destructive"
                  title="حذف الصورة"
                  disabled={isPending}
                  onClick={() => removePhoto(index)}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
          {photos.length < MAX_PHOTOS && (
            <button
              type="button"
              disabled={isPending}
              onClick={() => inputRef.current?.click()}
              className="flex min-h-32 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border text-xs text-muted-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-50"
            >
              <ImagePlus className="size-5" />
              {photos.length === 0 ? 'اختيار الصور' : 'إضافة صفحة'}
            </button>
          )}
        </div>

        {isPending && (
          <p className="text-sm text-muted-foreground">جاري تحليل الفاتورة بالذكاء الاصطناعي... قد يستغرق ذلك بضع ثوانٍ.</p>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)} disabled={isPending}>
            {t('common.cancel')}
          </Button>
          <Button type="button" onClick={handleSubmit} disabled={photos.length === 0 || isPending}>
            {isPending ? 'جاري الاستخراج...' : 'رفع واستخراج'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
