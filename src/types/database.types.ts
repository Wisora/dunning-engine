export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.18"
  }
  public: {
    Tables: {
      dunning_case_events: {
        Row: {
          action_type: string
          created_at: string
          detail: NonNullable<Json>
          dunning_case_id: string
          id: string
          tenant_id: string
        }
        ComputedFields: never
        Insert: {
          action_type: string
          created_at?: string
          detail?: NonNullable<Json>
          dunning_case_id: string
          id?: string
          tenant_id: string
        }
        Update: {
          action_type?: string
          created_at?: string
          detail?: NonNullable<Json>
          dunning_case_id?: string
          id?: string
          tenant_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "dunning_case_events_dunning_case_id_fkey"
            columns: ["dunning_case_id"]
            isOneToOne: false
            referencedRelation: "dunning_cases"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dunning_case_events_tenant_id_fkey"
            columns: ["tenant_id"]
            isOneToOne: false
            referencedRelation: "tenants"
            referencedColumns: ["id"]
          },
        ]
      }
      dunning_cases: {
        Row: {
          amount_minor: number
          attempt_count: number
          created_at: string
          currency: string
          customer_email: string
          customer_name: string | null
          external_customer_id: string | null
          external_invoice_id: string
          external_subscription_id: string | null
          failure_code: string | null
          failure_reason: string | null
          grace_expires_at: string | null
          id: string
          last_event_id: string | null
          mode: string
          next_retry_at: string | null
          provider: string
          recovered_amount_minor: number
          recovered_at: string | null
          retry_locked_by: string | null
          retry_locked_until: string | null
          status: string
          tenant_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount_minor: number
          attempt_count?: number
          created_at?: string
          currency: string
          customer_email: string
          customer_name?: string | null
          external_customer_id?: string | null
          external_invoice_id: string
          external_subscription_id?: string | null
          failure_code?: string | null
          failure_reason?: string | null
          grace_expires_at?: string | null
          id?: string
          last_event_id?: string | null
          mode?: string
          next_retry_at?: string | null
          provider: string
          recovered_amount_minor?: number
          recovered_at?: string | null
          retry_locked_by?: string | null
          retry_locked_until?: string | null
          status?: string
          tenant_id: string
          updated_at?: string
        }
        Update: {
          amount_minor?: number
          attempt_count?: number
          created_at?: string
          currency?: string
          customer_email?: string
          customer_name?: string | null
          external_customer_id?: string | null
          external_invoice_id?: string
          external_subscription_id?: string | null
          failure_code?: string | null
          failure_reason?: string | null
          grace_expires_at?: string | null
          id?: string
          last_event_id?: string | null
          mode?: string
          next_retry_at?: string | null
          provider?: string
          recovered_amount_minor?: number
          recovered_at?: string | null
          retry_locked_by?: string | null
          retry_locked_until?: string | null
          status?: string
          tenant_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "dunning_cases_last_event_id_fkey"
            columns: ["last_event_id"]
            isOneToOne: false
            referencedRelation: "webhook_events"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dunning_cases_tenant_id_fkey"
            columns: ["tenant_id"]
            isOneToOne: false
            referencedRelation: "tenants"
            referencedColumns: ["id"]
          },
        ]
      }
      failed_invoices: {
        Row: {
          amount: number
          attempt_count: number
          created_at: string
          currency: string
          customer_email: string
          customer_name: string | null
          id: string
          last_attempt_at: string
          metadata: NonNullable<Json>
          paystack_customer_code: string | null
          paystack_invoice_code: string | null
          paystack_subscription_code: string | null
          paystack_transaction_reference: string | null
          recovered_at: string | null
          recovery_token: string
          status: Database["public"]["Enums"]["recovery_status"]
          tenant_id: string
          token_expires_at: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          attempt_count?: number
          created_at?: string
          currency?: string
          customer_email: string
          customer_name?: string | null
          id?: string
          last_attempt_at?: string
          metadata?: NonNullable<Json>
          paystack_customer_code?: string | null
          paystack_invoice_code?: string | null
          paystack_subscription_code?: string | null
          paystack_transaction_reference?: string | null
          recovered_at?: string | null
          recovery_token?: string
          status?: Database["public"]["Enums"]["recovery_status"]
          tenant_id: string
          token_expires_at?: string
          updated_at?: string
        }
        Update: {
          amount?: number
          attempt_count?: number
          created_at?: string
          currency?: string
          customer_email?: string
          customer_name?: string | null
          id?: string
          last_attempt_at?: string
          metadata?: NonNullable<Json>
          paystack_customer_code?: string | null
          paystack_invoice_code?: string | null
          paystack_subscription_code?: string | null
          paystack_transaction_reference?: string | null
          recovered_at?: string | null
          recovery_token?: string
          status?: Database["public"]["Enums"]["recovery_status"]
          tenant_id?: string
          token_expires_at?: string
          updated_at?: string
        }
        Relationships: []
      }
      recovery_logs: {
        Row: {
          created_at: string
          event_type: Database["public"]["Enums"]["recovery_event_type"]
          failed_invoice_id: string
          id: string
          message: string | null
          payload: NonNullable<Json>
          status: string
          tenant_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          event_type: Database["public"]["Enums"]["recovery_event_type"]
          failed_invoice_id: string
          id?: string
          message?: string | null
          payload?: NonNullable<Json>
          status?: string
          tenant_id: string
        }
        Update: {
          created_at?: string
          event_type?: Database["public"]["Enums"]["recovery_event_type"]
          failed_invoice_id?: string
          id?: string
          message?: string | null
          payload?: NonNullable<Json>
          status?: string
          tenant_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "recovery_logs_failed_invoice_id_fkey"
            columns: ["failed_invoice_id"]
            isOneToOne: false
            referencedRelation: "failed_invoices"
            referencedColumns: ["id"]
          },
        ]
      }
      tenant_gateway_connections: {
        Row: {
          config: NonNullable<Json>
          created_at: string
          display_label: string | null
          id: string
          is_enabled: boolean
          metadata: NonNullable<Json>
          mode: string
          provider: string
          public_key: string | null
          secret_key: string | null
          secret_key_ref: string | null
          status: string
          tenant_id: string
          updated_at: string
          webhook_secret: string | null
          webhook_secret_ref: string | null
        }
        ComputedFields: never
        Insert: {
          config?: NonNullable<Json>
          created_at?: string
          display_label?: string | null
          id?: string
          is_enabled?: boolean
          metadata?: NonNullable<Json>
          mode?: string
          provider: string
          public_key?: string | null
          secret_key?: string | null
          secret_key_ref?: string | null
          status?: string
          tenant_id: string
          updated_at?: string
          webhook_secret?: string | null
          webhook_secret_ref?: string | null
        }
        Update: {
          config?: NonNullable<Json>
          created_at?: string
          display_label?: string | null
          id?: string
          is_enabled?: boolean
          metadata?: NonNullable<Json>
          mode?: string
          provider?: string
          public_key?: string | null
          secret_key?: string | null
          secret_key_ref?: string | null
          status?: string
          tenant_id?: string
          updated_at?: string
          webhook_secret?: string | null
          webhook_secret_ref?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "tenant_gateway_connections_tenant_id_fkey"
            columns: ["tenant_id"]
            isOneToOne: false
            referencedRelation: "tenants"
            referencedColumns: ["id"]
          },
        ]
      }
      tenant_members: {
        Row: {
          created_at: string
          id: string
          role: string
          tenant_id: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          role?: string
          tenant_id: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          role?: string
          tenant_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "tenant_members_tenant_id_fkey"
            columns: ["tenant_id"]
            isOneToOne: false
            referencedRelation: "tenants"
            referencedColumns: ["id"]
          },
        ]
      }
      tenant_notification_settings: {
        Row: {
          api_key_ref: string | null
          created_at: string
          email_provider: string
          id: string
          is_enabled: boolean
          sender_email: string | null
          sender_name: string | null
          tenant_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          api_key_ref?: string | null
          created_at?: string
          email_provider?: string
          id?: string
          is_enabled?: boolean
          sender_email?: string | null
          sender_name?: string | null
          tenant_id: string
          updated_at?: string
        }
        Update: {
          api_key_ref?: string | null
          created_at?: string
          email_provider?: string
          id?: string
          is_enabled?: boolean
          sender_email?: string | null
          sender_name?: string | null
          tenant_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "tenant_notification_settings_tenant_id_fkey"
            columns: ["tenant_id"]
            isOneToOne: true
            referencedRelation: "tenants"
            referencedColumns: ["id"]
          },
        ]
      }
      tenant_payout_settings: {
        Row: {
          account_identifier: string | null
          created_at: string
          id: string
          is_enabled: boolean
          metadata: NonNullable<Json>
          payout_currency: string | null
          payout_provider: string
          tenant_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          account_identifier?: string | null
          created_at?: string
          id?: string
          is_enabled?: boolean
          metadata?: NonNullable<Json>
          payout_currency?: string | null
          payout_provider: string
          tenant_id: string
          updated_at?: string
        }
        Update: {
          account_identifier?: string | null
          created_at?: string
          id?: string
          is_enabled?: boolean
          metadata?: NonNullable<Json>
          payout_currency?: string | null
          payout_provider?: string
          tenant_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "tenant_payout_settings_tenant_id_fkey"
            columns: ["tenant_id"]
            isOneToOne: false
            referencedRelation: "tenants"
            referencedColumns: ["id"]
          },
        ]
      }
      tenant_webhook_secrets: {
        Row: {
          current_secret: string
          previous_secret: string | null
          previous_secret_expires_at: string | null
          tenant_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          current_secret: string
          previous_secret?: string | null
          previous_secret_expires_at?: string | null
          tenant_id: string
          updated_at?: string
        }
        Update: {
          current_secret?: string
          previous_secret?: string | null
          previous_secret_expires_at?: string | null
          tenant_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      tenants: {
        Row: {
          created_at: string
          default_currency: string
          grace_period_days: number
          id: string
          name: string
          payout_email: string | null
          slug: string
          support_email: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          default_currency?: string
          grace_period_days?: number
          id?: string
          name: string
          payout_email?: string | null
          slug: string
          support_email: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          default_currency?: string
          grace_period_days?: number
          id?: string
          name?: string
          payout_email?: string | null
          slug?: string
          support_email?: string
          updated_at?: string
        }
        Relationships: []
      }
      webhook_events: {
        Row: {
          created_at: string
          error_message: string | null
          event_id: string | null
          event_type: string
          external_event_id: string
          id: string
          mode: string
          occurred_at: string | null
          payload: NonNullable<Json>
          processed_at: string | null
          processing_status: string
          provider: string
          received_at: string
          signature_valid: boolean
          status: string
          tenant_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          error_message?: string | null
          event_id?: string | null
          event_type: string
          external_event_id: string
          id?: string
          mode?: string
          occurred_at?: string | null
          payload: NonNullable<Json>
          processed_at?: string | null
          processing_status?: string
          provider: string
          received_at?: string
          signature_valid?: boolean
          status?: string
          tenant_id: string
        }
        Update: {
          created_at?: string
          error_message?: string | null
          event_id?: string | null
          event_type?: string
          external_event_id?: string
          id?: string
          mode?: string
          occurred_at?: string | null
          payload?: NonNullable<Json>
          processed_at?: string | null
          processing_status?: string
          provider?: string
          received_at?: string
          signature_valid?: boolean
          status?: string
          tenant_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "webhook_events_tenant_id_fkey"
            columns: ["tenant_id"]
            isOneToOne: false
            referencedRelation: "tenants"
            referencedColumns: ["id"]
          },
        ]
      }
      webhook_outbox_jobs: {
        Row: {
          attempts: number
          created_at: string
          event_id: string
          event_type: string
          id: string
          last_error: string | null
          locked_at: string | null
          locked_by: string | null
          occurred_at: string
          run_after: string
          status: string
          tenant_id: string
          updated_at: string
          webhook_event_id: string
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          created_at?: string
          event_id: string
          event_type: string
          id?: string
          last_error?: string | null
          locked_at?: string | null
          locked_by?: string | null
          occurred_at: string
          run_after?: string
          status?: string
          tenant_id: string
          updated_at?: string
          webhook_event_id: string
        }
        Update: {
          attempts?: number
          created_at?: string
          event_id?: string
          event_type?: string
          id?: string
          last_error?: string | null
          locked_at?: string | null
          locked_by?: string | null
          occurred_at?: string
          run_after?: string
          status?: string
          tenant_id?: string
          updated_at?: string
          webhook_event_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "webhook_outbox_jobs_webhook_event_id_fkey"
            columns: ["webhook_event_id"]
            isOneToOne: false
            referencedRelation: "webhook_events"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      dunning_currency_metrics: {
        Row: {
          active_cases_count: number | null
          active_dunning_minor: number | null
          currency: string | null
          mode: string | null
          recovered_cases_count: number | null
          recovered_revenue_minor: number | null
          recovery_rate_pct: number | null
          tenant_id: string | null
          total_tracked_cases_count: number | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "dunning_cases_tenant_id_fkey"
            columns: ["tenant_id"]
            isOneToOne: false
            referencedRelation: "tenants"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Functions: {
      claim_due_dunning_cases: {
        Args: {
          p_lease_seconds?: number
          p_limit?: number
          p_now?: string
          p_worker_id: string
        }
        Returns: {
          amount_minor: number
          attempt_count: number
          created_at: string
          currency: string
          customer_email: string
          customer_name: string | null
          external_customer_id: string | null
          external_invoice_id: string
          external_subscription_id: string | null
          failure_code: string | null
          failure_reason: string | null
          grace_expires_at: string | null
          id: string
          last_event_id: string | null
          mode: string
          next_retry_at: string | null
          provider: string
          recovered_amount_minor: number
          recovered_at: string | null
          retry_locked_by: string | null
          retry_locked_until: string | null
          status: string
          tenant_id: string
          updated_at: string
        }[]
        SetofOptions: {
          from: "*"
          to: "dunning_cases"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      claim_webhook_outbox_jobs: {
        Args: {
          p_batch_size?: number
          p_lease_seconds?: number
          p_worker_id: string
        }
        Returns: {
          attempts: number
          event_id: string
          event_type: string
          job_id: string
          occurred_at: string
          payload: Json
          tenant_id: string
          webhook_event_id: string
        }[]
      }
      get_recovery_invoice: {
        Args: { token_input: string }
        Returns: {
          amount: number
          business_name: string
          currency: string
          customer_email: string
          customer_name: string
          invoice_id: string
          is_expired: boolean
          paystack_public_key: string
          status: string
          support_email: string
        }[]
      }
      ingest_webhook_event: {
        Args: {
          p_event_id: string
          p_event_type: string
          p_occurred_at: string
          p_payload: Json
          p_tenant_id: string
        }
        Returns: {
          inserted: boolean
          outbox_job_id: string
          webhook_event_id: string
        }[]
      }
    }
    Enums: {
      recovery_event_type:
        | "email_sent"
        | "email_opened"
        | "recovery_page_viewed"
        | "card_update_attempted"
        | "payment_recovered"
        | "recovery_abandoned"
      recovery_status:
        | "pending"
        | "retrying"
        | "recovered"
        | "failed"
        | "cancelled"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      recovery_event_type: [
        "email_sent",
        "email_opened",
        "recovery_page_viewed",
        "card_update_attempted",
        "payment_recovered",
        "recovery_abandoned",
      ],
      recovery_status: [
        "pending",
        "retrying",
        "recovered",
        "failed",
        "cancelled",
      ],
    },
  },
} as const
