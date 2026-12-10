"use client"

import * as React from "react"
import { useToast } from "@/hooks/use-toast"

type BannerToastProps = {
  isVisible: boolean
  title: string
  message: string
}

/**
 * EGM P0: WhatsApp TOS Compliance Banner
 * Displays a persistent toast banner when WhatsApp automation is in use.
 * The banner remains visible until the user dismisses it or the session ends.
 */
export function BannerToast({ isVisible, title, message }: BannerToastProps) {
  const { toast } = useToast()

  // Only show the banner when isVisible is true
  React.useEffect(() => {
    if (isVisible) {
      const { id } = toast({
        title,
        description: message,
        variant: "destructive",
        action: (
          <button
            className="text-slate-300 hover:text-slate-200 text-sm font-medium underline"
            onClick={() => {}}
            aria-label="Dismiss TOS compliance banner"
          >
            ✓ Acknowledged
          </button>
        ),
        // Don't auto-dismiss - this is a compliance banner
        open: true,
      })
      // We don't need to return the id since this is a persistent banner,
      // but we store it so we can reference it if needed
    }
  }, [isVisible, title, message])

  // The toast is rendered by the Toaster component in the app layout
  // This component exists solely to trigger the toast system
  return null
}