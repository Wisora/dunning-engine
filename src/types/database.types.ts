export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type RecoveryStatus = 'pending' | 'retrying' | 'recovered' | 'failed' | 'cancelled';

export type RecoveryEventType =
  | 'email_sent'
  | 'email_opened'
  | 'recovery_page_viewed'
  | 'card_update_attempted'
  | 'payment_recovered'
  | 'recovery_abandoned';

export type GatewayProvider = 'paystack' | 'stripe' | 'payoneer';
export type GatewayMode = 'test' | 'live';
export type TenantMemberRole = 'owner' | 'admin' | 'member';

export interface Database {
  public: {
    Tables: {
      tenants: {
        Row: {
          id: string;
          user_id: string | null;
          name: string;
          business_name: string | null;
          support_email: string | null;
          default_currency: string;
          currency: string | null;
          payout_email: string | null;
          paystack_public_key: string | null;
          paystack_secret_key: string | null;
          resend_api_key: string | null;
          payoneer_email: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          name?: string;
          business_name?: string | null;
          support_email?: string | null;
          default_currency?: string;
          currency?: string | null;
          payout_email?: string | null;
          paystack_public_key?: string | null;
          paystack_secret_key?: string | null;
          resend_api_key?: string | null;
          payoneer_email?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          name?: string;
          business_name?: string | null;
          support_email?: string | null;
          default_currency?: string;
          currency?: string | null;
          payout_email?: string | null;
          paystack_public_key?: string | null;
          paystack_secret_key?: string | null;
          resend_api_key?: string | null;
          payoneer_email?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      tenant_members: {
        Row: {
          id: string;
          tenant_id: string;
          user_id: string;
          role: TenantMemberRole | string;
          created_at: string;
        };
        Insert: {
          id?: string;
          tenant_id: string;
          user_id: string;
          role?: TenantMemberRole | string;
          created_at?: string;
        };
        Update: {
          id?: string;
          tenant_id?: string;
          user_id?: string;
          role?: TenantMemberRole | string;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'tenant_members_tenant_id_fkey';
            columns: ['tenant_id'];
            isOneToOne: false;
            referencedRelation: 'tenants';
            referencedColumns: ['id'];
          }
        ];
      };
      tenant_gateway_connections: {
        Row: {
          id: string;
          tenant_id: string;
          provider: GatewayProvider;
          mode: GatewayMode;
          public_key: string | null;
          secret_key: string | null;
          webhook_secret: string | null;
          status: string | null;
          config: Json;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          tenant_id: string;
          provider: GatewayProvider;
          mode?: GatewayMode;
          public_key?: string | null;
          secret_key?: string | null;
          webhook_secret?: string | null;
          status?: string | null;
          config?: Json;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          tenant_id?: string;
          provider?: GatewayProvider;
          mode?: GatewayMode;
          public_key?: string | null;
          secret_key?: string | null;
          webhook_secret?: string | null;
          status?: string | null;
          config?: Json;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'tenant_gateway_connections_tenant_id_fkey';
            columns: ['tenant_id'];
            isOneToOne: false;
            referencedRelation: 'tenants';
            referencedColumns: ['id'];
          }
        ];
      };
      webhook_events: {
        Row: {
          id: string;
          tenant_id: string;
          provider: GatewayProvider | string;
          mode: GatewayMode | string;
          event_type?: string;
          external_event_id: string;
          payload: Json;
          created_at: string;
        };
        Insert: {
          id?: string;
          tenant_id: string;
          provider: GatewayProvider | string;
          mode?: GatewayMode | string;
          event_type?: string;
          external_event_id: string;
          payload?: Json;
          created_at?: string;
        };
        Update: {
          id?: string;
          tenant_id?: string;
          provider?: GatewayProvider | string;
          mode?: GatewayMode | string;
          event_type?: string;
          external_event_id?: string;
          payload?: Json;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'webhook_events_tenant_id_fkey';
            columns: ['tenant_id'];
            isOneToOne: false;
            referencedRelation: 'tenants';
            referencedColumns: ['id'];
          }
        ];
      };
      dunning_cases: {
        Row: {
          id: string;
          tenant_id: string;
          provider: GatewayProvider | string;
          mode: GatewayMode | string;
          external_invoice_id: string | null;
          external_customer_id: string | null;
          external_subscription_id: string | null;
          customer_email: string | null;
          customer_name: string | null;
          amount_minor: number;
          recovered_amount_minor: number;
          currency: string;
          status: RecoveryStatus | string;
          failure_code: string | null;
          failure_reason: string | null;
          attempt_count: number;
          next_retry_at: string | null;
          grace_expires_at: string | null;
          last_event_id: string | null;
          recovered_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          tenant_id: string;
          provider: GatewayProvider | string;
          mode?: GatewayMode | string;
          external_invoice_id?: string | null;
          external_customer_id?: string | null;
          external_subscription_id?: string | null;
          customer_email?: string | null;
          customer_name?: string | null;
          amount_minor: number;
          recovered_amount_minor?: number;
          currency: string;
          status?: RecoveryStatus | string;
          failure_code?: string | null;
          failure_reason?: string | null;
          attempt_count?: number;
          next_retry_at?: string | null;
          grace_expires_at?: string | null;
          last_event_id?: string | null;
          recovered_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          tenant_id?: string;
          provider?: GatewayProvider | string;
          mode?: GatewayMode | string;
          external_invoice_id?: string | null;
          external_customer_id?: string | null;
          external_subscription_id?: string | null;
          customer_email?: string | null;
          customer_name?: string | null;
          amount_minor?: number;
          recovered_amount_minor?: number;
          currency?: string;
          status?: RecoveryStatus | string;
          failure_code?: string | null;
          failure_reason?: string | null;
          attempt_count?: number;
          next_retry_at?: string | null;
          grace_expires_at?: string | null;
          last_event_id?: string | null;
          recovered_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'dunning_cases_tenant_id_fkey';
            columns: ['tenant_id'];
            isOneToOne: false;
            referencedRelation: 'tenants';
            referencedColumns: ['id'];
          }
        ];
      };
      failed_invoices: {
        Row: {
          id: string;
          tenant_id: string;
          customer_email: string;
          customer_name: string | null;
          amount: number;
          currency: string;
          paystack_customer_code: string | null;
          paystack_subscription_code: string | null;
          paystack_invoice_code: string | null;
          paystack_transaction_reference: string | null;
          attempt_count: number;
          status: RecoveryStatus;
          recovery_token: string;
          token_expires_at: string;
          recovered_at: string | null;
          last_attempt_at: string;
          metadata: Json;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          tenant_id: string;
          customer_email: string;
          customer_name?: string | null;
          amount: number;
          currency?: string;
          paystack_customer_code?: string | null;
          paystack_subscription_code?: string | null;
          paystack_invoice_code?: string | null;
          paystack_transaction_reference?: string | null;
          attempt_count?: number;
          status?: RecoveryStatus;
          recovery_token?: string;
          token_expires_at?: string;
          recovered_at?: string | null;
          last_attempt_at?: string;
          metadata?: Json;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          tenant_id?: string;
          customer_email?: string;
          customer_name?: string | null;
          amount?: number;
          currency?: string;
          paystack_customer_code?: string | null;
          paystack_subscription_code?: string | null;
          paystack_invoice_code?: string | null;
          paystack_transaction_reference?: string | null;
          attempt_count?: number;
          status?: RecoveryStatus;
          recovery_token?: string;
          token_expires_at?: string;
          recovered_at?: string | null;
          last_attempt_at?: string;
          metadata?: Json;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'failed_invoices_tenant_id_fkey';
            columns: ['tenant_id'];
            isOneToOne: false;
            referencedRelation: 'tenants';
            referencedColumns: ['id'];
          }
        ];
      };
      recovery_logs: {
        Row: {
          id: string;
          tenant_id: string;
          failed_invoice_id: string;
          event_type: RecoveryEventType;
          status: string;
          message: string | null;
          payload: Json;
          created_at: string;
        };
        Insert: {
          id?: string;
          tenant_id: string;
          failed_invoice_id: string;
          event_type: RecoveryEventType;
          status?: string;
          message?: string | null;
          payload?: Json;
          created_at?: string;
        };
        Update: {
          id?: string;
          tenant_id?: string;
          failed_invoice_id?: string;
          event_type?: RecoveryEventType;
          status?: string;
          message?: string | null;
          payload?: Json;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'recovery_logs_failed_invoice_id_fkey';
            columns: ['failed_invoice_id'];
            isOneToOne: false;
            referencedRelation: 'failed_invoices';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'recovery_logs_tenant_id_fkey';
            columns: ['tenant_id'];
            isOneToOne: false;
            referencedRelation: 'tenants';
            referencedColumns: ['id'];
          }
        ];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      get_recovery_invoice: {
        Args: {
          token_input: string;
        };
        Returns: {
          invoice_id: string;
          business_name: string;
          support_email: string;
          customer_email: string;
          customer_name: string | null;
          amount: number;
          currency: string;
          status: RecoveryStatus;
          is_expired: boolean;
          paystack_public_key: string | null;
        }[];
      };
    };
    Enums: {
      recovery_status: RecoveryStatus;
      recovery_event_type: RecoveryEventType;
    };
  };
}