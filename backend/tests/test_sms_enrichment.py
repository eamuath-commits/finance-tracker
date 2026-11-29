"""
Regression tests for SMS -> statement name enrichment.

Pure unit tests: sms_enrichment deliberately has no SQLAlchemy dependency, so
the matcher can be exercised directly. These lock the safety properties — the
ones whose failure silently corrupts a real ledger rather than throwing.
"""
from datetime import datetime, timedelta

import sms_enrichment as E


def _sms(header_ts: str, body: str) -> str:
    return f"----------------------------------------------------\n{header_ts} from AlRajhiBank\n\n{body}\n"


def _tx(tx_id, ts, amount, type_, merchant):
    return E.TxRow(id=tx_id, timestamp=datetime.strptime(ts, "%Y-%m-%d %H:%M:%S"),
                   amount=amount, type=type_, merchant=merchant)


class TestNoiseIsNeverEnriched:
    """Messages where no money moved must never name a transaction."""

    def test_otp_quoting_the_same_amount_does_not_enrich(self):
        # The sharpest trap: an OTP quotes the amount of the transfer that
        # follows seconds later, so amount+time alone would match the real row.
        raw = _sms("2026-03-02 23:48:58", "OTP Code:3201\nReason:Rajhi Transfer - Mobile App\nAmount:150.00 SAR")
        txs = [_tx("t1", "2026-03-02 23:48:58", 150.0, "debit", "معاذ")]
        res = E.match(E.parse_export(raw), txs)
        assert res.proposals == []

    def test_declined_transaction_does_not_enrich(self):
        # Has BOTH an amount and a merchant, but the money never moved.
        raw = _sms("2026-03-04 23:22:48",
                   "Transaction Declined: Insufficient funds.\nTransaction: Online Purchase\n"
                   "Card: 7868\nAmount: SAR 31.29\nAt: ADOBE *8\nDate: 4/3/26 23:22")
        txs = [_tx("t1", "2026-03-04 23:22:48", 31.29, "debit", "معاذ")]
        res = E.match(E.parse_export(raw), txs)
        assert res.proposals == []

    def test_declined_outgoing_transfer_with_a_name_does_not_enrich(self):
        raw = _sms("2026-03-01 22:17:11",
                   "Outgoing Funds Transfer Declined\nFrom: *1505\nTo: أكاديمية فارس رياضية\n"
                   "IBAN: *6000\nAmount: 1100 SAR\nReason: System error [Error DS24]")
        txs = [_tx("t1", "2026-03-01 22:17:11", 1100.0, "debit", "محمد")]
        res = E.match(E.parse_export(raw), txs)
        assert res.proposals == []

    def test_beneficiary_management_does_not_enrich(self):
        raw = _sms("2026-03-07 22:00:21", "Beneficiary added: MD MITHU PRODHAN")
        txs = [_tx("t1", "2026-03-07 22:00:21", 700.0, "debit", "محمد")]
        assert E.match(E.parse_export(raw), txs).proposals == []


class TestRealEventsEnrich:
    def test_purchase_names_the_merchant(self):
        raw = _sms("2026-03-01 02:08:31",
                   "Online Purchase\nBy:9365;mada-Apple Pay\nFrom:1505\nAmount:SAR 88.74\nAt:HUNGERSTA\n1/3/26 02:08")
        txs = [_tx("t1", "2026-03-01 02:08:31", 88.74, "debit", "POS purchase Apple pay (Domestic)")]
        res = E.match(E.parse_export(raw), txs)
        assert len(res.proposals) == 1
        assert res.proposals[0].new_merchant == "HUNGERSTA"

    def test_transfer_names_the_beneficiary_not_the_account_number(self):
        # The shape has TWO "To:" lines — one name, one 4-digit account.
        raw = _sms("2026-03-01 01:19:01",
                   "Debit Internal Transfer\nFrom:1505\nAmount:SAR 440\nTo:MOHAMMED ISLAM\nTo:0477\n26/3/1 01:18")
        txs = [_tx("t1", "2026-03-01 01:19:01", 440.0, "debit", "محمد")]
        res = E.match(E.parse_export(raw), txs)
        assert len(res.proposals) == 1
        assert res.proposals[0].new_merchant == "MOHAMMED ISLAM"


class TestLoanInstalmentRule:
    """The statement posts a loan instalment a DAY after the bank SMSes it, and
    the amount is shared with unrelated transfers — so this class gets a wider
    window that must apply ONLY against loan-labelled rows."""

    LOAN_SMS = _sms("2026-04-24 20:13:55",
                    "Debit: Loan Instalment\nInstalment: SAR 3032.19\nFrom: 5225\n"
                    "Remaining Amount: SAR 213776.32\n24/4/26 20:04")

    def test_enriches_the_loan_row_a_day_later(self):
        txs = [_tx("loan", "2026-04-25 20:04:15", 3032.19, "debit", "Debit T & F installments")]
        res = E.match(E.parse_export(self.LOAN_SMS), txs)
        assert len(res.proposals) == 1
        assert res.proposals[0].new_merchant == "Loan Instalment"

    def test_never_writes_onto_a_same_amount_non_loan_row(self):
        # A transfer of the identical amount on the neighbouring day must be
        # left alone — this is the corruption the label gate exists to prevent.
        txs = [_tx("transfer", "2026-04-24 12:21:52", 3032.19, "debit", "معاذ")]
        res = E.match(E.parse_export(self.LOAN_SMS), txs)
        assert all(p.new_merchant != "Loan Instalment" for p in res.proposals)

    def test_prefers_the_loan_row_when_both_are_present(self):
        txs = [
            _tx("transfer", "2026-04-24 12:21:52", 3032.19, "debit", "معاذ"),
            _tx("loan", "2026-04-25 20:04:15", 3032.19, "debit", "Debit T & F installments"),
        ]
        res = E.match(E.parse_export(self.LOAN_SMS), txs)
        named = {p.transaction_id: p.new_merchant for p in res.proposals}
        assert named.get("loan") == "Loan Instalment"
        assert named.get("transfer") != "Loan Instalment"


class TestInternationalSettlementLag:
    """An international purchase is SMSed at the point of sale but settles onto the
    statement a few days later (reported: SMS 28/6 -> statement 1/7), with a
    different posting time-of-day. Like loans, the wider window applies ONLY
    against International-labelled rows, and the SMS must precede the posting."""

    INTL_SMS = _sms("2026-06-28 20:27:16",
                    "PoS International Purchase\nBy:9365;mada\nAmount:SAR 1199.00\n"
                    "Country:Saudi Arabia\nAt:Darkisa\n28/6/26 20:27")

    def test_enriches_the_international_row_days_later(self):
        txs = [_tx("intl", "2026-07-01 19:04:30", 1199.0, "debit",
                   "Online purchase Apple pay (International)")]
        res = E.match(E.parse_export(self.INTL_SMS), txs)
        assert len(res.proposals) == 1
        assert res.proposals[0].new_merchant == "Darkisa"

    def test_does_not_write_onto_a_non_international_row_days_apart(self):
        # The wide window is gated to International-labelled rows; a generic row
        # three days away must be left alone (the 45s rule can't reach it either).
        txs = [_tx("other", "2026-07-01 19:04:30", 1199.0, "debit",
                   "POS purchase Apple pay (Domestic)")]
        assert E.match(E.parse_export(self.INTL_SMS), txs).proposals == []

    def test_ignores_a_same_amount_international_row_outside_the_window(self):
        # >5 days after the SMS is beyond the settlement lag — not this purchase.
        txs = [_tx("far", "2026-07-10 12:00:00", 1199.0, "debit",
                   "Online purchase Apple pay (International)")]
        assert E.match(E.parse_export(self.INTL_SMS), txs).proposals == []

    def test_does_not_match_a_posting_dated_before_the_sms(self):
        # Settlement only ever runs forward: a row BEFORE the point-of-sale SMS
        # is a different transaction.
        txs = [_tx("before", "2026-06-24 12:00:00", 1199.0, "debit",
                   "Online purchase Apple pay (International)")]
        assert E.match(E.parse_export(self.INTL_SMS), txs).proposals == []

    def test_two_international_rows_in_the_window_are_refused(self):
        # One SMS cannot decide between two equally-plausible International rows.
        txs = [
            _tx("i1", "2026-06-30 10:00:00", 1199.0, "debit", "Online purchase Apple pay (International)"),
            _tx("i2", "2026-07-01 19:04:30", 1199.0, "debit", "Online purchase Apple pay (International)"),
        ]
        res = E.match(E.parse_export(self.INTL_SMS), txs)
        assert len(res.proposals) == 0, "ambiguous same-amount pair must be skipped, not guessed"


class TestAmbiguityIsRefused:
    def test_two_identical_transactions_are_left_alone(self):
        # One SMS cannot decide between two equally-plausible rows.
        raw = _sms("2026-03-20 07:31:50",
                   "Withdrawal:ATM\nBy:9365;mada\nAmount:SAR 50\nPlace:TABADOR SHOWROOM\n20/3/26 07:32")
        base = datetime(2026, 3, 20, 7, 31, 50)
        txs = [
            E.TxRow(id="a", timestamp=base, amount=50.0, type="debit", merchant="معاذ"),
            E.TxRow(id="b", timestamp=base + timedelta(seconds=5), amount=50.0, type="debit", merchant="معاذ"),
        ]
        res = E.match(E.parse_export(raw), txs)
        assert len(res.proposals) <= 1, "a single SMS must not name two different rows"

    def test_no_row_is_ever_named_twice(self):
        raw = _sms("2026-03-01 02:08:31",
                   "Online Purchase\nBy:9365;mada-Apple Pay\nFrom:1505\nAmount:SAR 88.74\nAt:HUNGERSTA\n1/3/26 02:08")
        txs = [_tx("t1", "2026-03-01 02:08:31", 88.74, "debit", "معاذ")]
        res = E.match(E.parse_exports([raw, raw, raw]), txs)
        assert len({p.transaction_id for p in res.proposals}) == len(res.proposals)


class TestOrderedClusterDisambiguation:
    """Two same-amount, same-day, date-only (midnight) rows matched by two named
    SMS: the bijection cannot tell them apart, so an ISOLATED N-to-N cluster is
    paired by chronological order — statement row order <-> SMS time order. Guarded
    so it only fires with row_index present and equal counts."""

    @staticmethod
    def _stc(ts, name, amount="1500.00"):
        body = f"Debit Transfer Sponsored\nAmount:{amount}SAR\nto:{name}\nAcc:7195*\nAt:01/02/26 03:17"
        return f"----------------------------------------------------\n{ts} from STC Bank\n\n{body}\n"

    @staticmethod
    def _tx(tid, row_index, merchant="Musaned"):
        return E.TxRow(id=tid, timestamp=datetime(2026, 2, 1, 0, 0, 0), amount=1500.0,
                       type="debit", merchant=merchant, bank="stc", row_index=row_index)

    def test_pairs_by_chronological_order(self):
        evs = E.parse_exports([self._stc("2026-02-01 03:17:20", "MAE CLAIRE BARQUILLA"),
                               self._stc("2026-02-01 03:17:55", "NORMA CAFE")])
        res = E.match(evs, [self._tx("A", 3), self._tx("B", 4)])
        got = {p.transaction_id: p.new_merchant for p in res.proposals}
        # earlier row (3) <- earlier SMS (03:17:20); later row (4) <- later SMS
        assert got == {"A": "MAE CLAIRE BARQUILLA", "B": "NORMA CAFE"}

    def test_needs_equal_counts(self):
        evs = E.parse_exports([self._stc("2026-02-01 03:17:20", "MAE CLAIRE BARQUILLA")])
        assert E.match(evs, [self._tx("A", 3), self._tx("B", 4)]).proposals == []

    def test_not_applied_without_row_index(self):
        # No row order to pair on -> stays ambiguous (the safe default).
        evs = E.parse_exports([self._stc("2026-02-01 03:17:20", "MAE CLAIRE BARQUILLA"),
                               self._stc("2026-02-01 03:17:55", "NORMA CAFE")])
        txs = [E.TxRow(id="A", timestamp=datetime(2026, 2, 1), amount=1500.0, type="debit",
                       merchant="Musaned", bank="stc"),
               E.TxRow(id="B", timestamp=datetime(2026, 2, 1), amount=1500.0, type="debit",
                       merchant="Musaned", bank="stc")]
        assert E.match(evs, txs).proposals == []

    def test_an_already_named_row_breaks_the_cluster(self):
        # If one of the two rows already carries a real name the cluster is no
        # longer a clean N-to-N, so nothing is guessed.
        evs = E.parse_exports([self._stc("2026-02-01 03:17:20", "MAE CLAIRE BARQUILLA"),
                               self._stc("2026-02-01 03:17:55", "NORMA CAFE")])
        res = E.match(evs, [self._tx("A", 3, merchant="ALREADY REAL"), self._tx("B", 4)])
        assert res.proposals == []


class TestDedupeAcrossExports:
    """Phone exports overlap heavily. Without de-duplication two identical SMS
    both claim the same row, it looks contested, and NOTHING is enriched."""

    def test_overlapping_exports_still_enrich(self):
        raw = _sms("2026-03-01 02:08:31",
                   "Online Purchase\nBy:9365;mada-Apple Pay\nFrom:1505\nAmount:SAR 88.74\nAt:HUNGERSTA\n1/3/26 02:08")
        txs = [_tx("t1", "2026-03-01 02:08:31", 88.74, "debit", "POS purchase Apple pay (Domestic)")]
        res = E.match(E.parse_exports([raw, raw]), txs)
        assert len(res.proposals) == 1
        assert res.proposals[0].new_merchant == "HUNGERSTA"

    def test_identical_messages_collapse(self):
        raw = _sms("2026-03-01 02:08:31",
                   "Online Purchase\nBy:9365;mada-Apple Pay\nFrom:1505\nAmount:SAR 88.74\nAt:HUNGERSTA\n1/3/26 02:08")
        assert len(E.parse_exports([raw, raw, raw])) == len(E.parse_export(raw))


class TestIdempotency:
    def test_a_proposal_that_would_change_nothing_is_suppressed(self):
        # Otherwise a re-run keeps re-proposing rows it already wrote — notably
        # "Loan Instalment", which still reads as a generic loan label.
        loan = _sms("2026-04-24 20:13:55",
                    "Debit: Loan Instalment\nInstalment: SAR 3032.19\nFrom: 5225\n24/4/26 20:04")
        txs = [_tx("loan", "2026-04-25 20:04:15", 3032.19, "debit", "Loan Instalment")]
        res = E.match(E.parse_export(loan), txs)
        assert res.proposals == []

    def test_already_named_rows_are_not_overwritten(self):
        raw = _sms("2026-03-01 02:08:31",
                   "Online Purchase\nBy:9365;mada-Apple Pay\nFrom:1505\nAmount:SAR 88.74\nAt:HUNGERSTA\n1/3/26 02:08")
        txs = [_tx("t1", "2026-03-01 02:08:31", 88.74, "debit", "MY OWN CAREFUL NAME")]
        assert E.match(E.parse_export(raw), txs).proposals == []


class TestGenericLabelGate:
    def test_statement_type_labels_are_replaceable(self):
        for label in ("POS purchase Apple pay (Domestic)", "Online purchase (International)",
                      "Debit - Credit Cards Transactions", "Debit T & F installments", "معاذ",
                      # Musaned is the pay PLATFORM, not the payee — the SMS names the worker.
                      "Musaned",
                      # SARIE instant-payment RAIL — labels the rail, not the counterparty.
                      "Sariee Inward Payments", "Sarie Payment Order", "Sariee Outward Payments"):
            assert E.is_generic_label(label), f"{label!r} should be replaceable"

    def test_a_real_name_is_protected(self):
        for label in ("HUNGERSTA", "MOHAMMED ISLAM", "SAUDI ELECTRIC COMPANY",
                      # a real name that merely STARTS with "Sarie" is not the rail.
                      "SARIE ABDULLAH"):
            assert not E.is_generic_label(label), f"{label!r} must be protected"

    def test_loan_labels_are_recognised(self):
        assert E.is_loan_label("Debit T & F installments")
        assert E.is_loan_label("Loan Instalment")
        assert not E.is_loan_label("HUNGERSTA")


class TestSmsTimeAdoption:
    """A date-only statement row (stamped midnight) may take its matched SMS's
    time-of-day, but enrichment must never move it to another calendar date."""
    @staticmethod
    def _dt(s):
        return datetime.strptime(s, "%Y-%m-%d %H:%M:%S")

    def test_midnight_row_adopts_the_sms_time(self):
        assert self._dt("2026-08-02 11:12:10") == E.adopted_time(
            self._dt("2026-08-02 00:00:00"), self._dt("2026-08-02 11:12:10"))

    def test_a_row_with_a_real_time_is_left_alone(self):
        # Al Rajhi rows carry a real posting time; never overwrite it.
        assert E.adopted_time(
            self._dt("2026-08-02 14:38:22"), self._dt("2026-08-02 11:12:10")) is None

    def test_never_moves_to_another_date(self):
        # Same time-of-day but a different day must be refused, so a transaction is
        # never relocated to another date by enrichment.
        assert E.adopted_time(
            self._dt("2026-08-02 00:00:00"), self._dt("2026-08-03 11:12:10")) is None

    def test_missing_inputs_change_nothing(self):
        assert E.adopted_time(None, self._dt("2026-08-02 11:12:10")) is None
        assert E.adopted_time(self._dt("2026-08-02 00:00:00"), None) is None


class TestAmountParsing:
    def test_handles_every_currency_form_in_the_export(self):
        # A SAR-only regex silently dropped 56% of money events.
        for body, expected in [
            ("Amount:SAR 440", 440.0),
            ("Amount:102.33 SAR", 102.33),
            ("Amount: USD 31.29", 31.29),
            ("Amount:92.69 USD", 92.69),
            ("Amount:SR 59629.74", 59629.74),
            ("Amount:1,100.00 SAR", 1100.0),
            ("تم سحب 1000.00 ريال من حسابك", 1000.0),
        ]:
            amount, _ = E.parse_amount(body)
            assert amount == expected, f"{body!r} -> {amount}, expected {expected}"

    def test_foreign_currency_is_flagged_not_silently_taken_as_sar(self):
        _, currency = E.parse_amount("Amount: USD 31.29")
        assert currency == "USD"


def _sms_from(sender, ts, body):
    return f"----------------------------------------------------\n{ts} from {sender}\n\n{body}\n"


class TestSTCDialect:
    """STC Bank uses different message templates from Al Rajhi; the sender selects
    the dialect. Purchases carry the merchant in From:/At:, transfers the person."""

    def test_outward_transfer_names_the_recipient(self):
        body = "Internal outward transfer\nAmount:165.00SAR\nTo:ABDULLAH ALASIRI\nAcc:1048*\nAt:31/10/25 20:23"
        assert E.classify(body, "STC Bank") == (E._MONEY_NAMED, "stc_transfer_out", "debit", "ABDULLAH ALASIRI")

    def test_outcome_transfer_reads_the_to_field_not_the_description(self):
        # "Outcome Transfer to Sponsored" has a lowercase "to" in the description
        # line; the recipient is the To: FIELD ("M BARQUILLA"), which must win over
        # the stray mid-sentence "to Sponsored".
        body = "Outcome Transfer to Sponsored\nAmount:1000 SAR\nTo:M BARQUILLA\nAcc:195\nAt:02/08/26 11:12"
        assert E.classify(body, "STC Bank") == (E._MONEY_NAMED, "stc_transfer_out", "debit", "M BARQUILLA")

    def test_purchase_names_the_merchant(self):
        body = "Apple Pay Purchase\nVia: *6070\nAmount: 39.91 SAR\nFrom: Absher 2\nAt: 08/07/25 01:21"
        assert E.classify(body, "STC Bank")[1:] == ("stc_purchase", "debit", "Absher 2")

    def test_incoming_transfer_names_the_sender(self):
        body = "Inward transfer (SARIE)\n1.00 SAR\nFrom MUATH ALASIRI\nFrom AL RAJHI BANK\nAccount *863\n31-07-2025 10:43"
        assert E.classify(body, "STC Bank")[1:] == ("stc_transfer_in", "credit", "MUATH ALASIRI")

    def test_topup_is_money_but_unnamed(self):
        k, s, d, n = E.classify("Adding money to account\nAmount: 153.45 SAR\nVia: *XXXX\nAt: 31/05/25 19:52", "STC Bank")
        assert k == E._MONEY_UNNAMED and n is None


class TestJaziraDialect:
    def test_online_purchase_names_the_merchant(self):
        body = ("Online Purchase Apple Pay Credit Card: 4897 at :SAUDI ELECTRICITY COMP of : 1095.43 SAR "
                "on : 2026-01-15 21:58 Available Balance is: 23395.89 SAR")
        assert E.classify(body, "Jazira Bank")[1:] == ("jazira_purchase", "debit", "SAUDI ELECTRICITY COMP")

    def test_pos_purchase_names_the_merchant(self):
        body = "POS Purchase (Apple Pay) \nCredit Card: 4897 \nat :The Cheese Cake Factory R \nof: 355.00 SAR"
        assert E.classify(body, "Jazira Bank")[3] == "The Cheese Cake Factory R"

    def test_outgoing_transfer_names_recipient(self):
        body = "Outgoing Funds Transfer Approved\nDebited from Account: 8001\nTo: MUATH ALAS**\nAmount: SAR 2,500.00\nIBAN/Alias: 7772"
        assert E.classify(body, "Jazira Bank")[1:] == ("jazira_transfer_out", "debit", "MUATH ALAS**")

    def test_credit_transfer_names_the_sender_not_the_dest_account(self):
        body = "Credit transfer Internal \nAmount: SAR 1.00\nTo: 8002\nSender Name: M.ALASIRI\nSender Account No.: 8001\nDate:2026-01-05 15:04"
        assert E.classify(body, "Jazira Bank")[1:] == ("jazira_transfer_in", "credit", "M.ALASIRI")

    def test_empty_sender_name_does_not_capture_the_date_line(self):
        # Regression: the field regex used to cross the newline into 'Date: ...'.
        body = "Credit transfer: Local\nVia: X\nAmount: SAR 5.00\nTo: 8001\nSender Name:\nDate: 2026-03-30 09:38"
        assert (E.classify(body, "Jazira Bank")[3] or "") .find("Date") == -1

    def test_loan_instalment_is_recognised(self):
        body = "Debit transfer: Loan Instalment\nFrom: 8001\nInstalment: SAR 19,099.85\nFor: Personal Loan"
        assert E.classify(body, "Jazira Bank")[1:] == ("loan_instalment", "debit", "Loan Instalment")


class TestDateOnlyStatementMatching:
    """STC / Aljazira statement rows carry no time-of-day (all 00:00:00), so the
    45s window can never reach them. Match on calendar date + amount + direction,
    gated to the same bank and disambiguated by the bijection."""

    def _sms(self, ts):
        return _sms_from("STC Bank", ts, "Internal outward transfer\nAmount:165.00SAR\nTo:ABDULLAH ALASIRI\nAt:x")

    def _row(self, day, bank="stc", tid="r"):
        return E.TxRow(id=tid, timestamp=datetime(2026, 1, day, 0, 0, 0), amount=165.0,
                       type="debit", merchant="Internal transfer", bank=bank)

    def test_same_day_date_only_row_is_named(self):
        res = E.match(E.parse_export(self._sms("2026-01-10 14:30:00")), [self._row(10)])
        assert len(res.proposals) == 1 and res.proposals[0].new_merchant == "ABDULLAH ALASIRI"

    def test_different_day_is_not_matched(self):
        assert E.match(E.parse_export(self._sms("2026-01-10 14:30:00")), [self._row(11)]).proposals == []

    def test_a_different_banks_row_is_never_claimed(self):
        assert E.match(E.parse_export(self._sms("2026-01-10 14:30:00")), [self._row(10, bank="alrajhi")]).proposals == []

    def test_two_same_amount_rows_on_the_day_are_refused(self):
        rows = [self._row(10, tid="a"), self._row(10, tid="b")]
        assert E.match(E.parse_export(self._sms("2026-01-10 14:30:00")), rows).proposals == []


class TestOwnAccountTransferNaming:
    SMS = _sms_from("AlRajhiBank", "2026-04-24 12:21:57",
                    "Transfer Between Your Accounts\nAmount: SR 3032.19\nTo: 5225\n26/4/24 12:21")

    def _row(self):
        return _tx("r", "2026-04-24 12:21:52", 3032.19, "debit", "معاذ")

    def test_names_the_destination_account(self):
        res = E.match(E.parse_export(self.SMS), [self._row()], account_names={"5225": "Auto Lease"})
        assert len(res.proposals) == 1 and res.proposals[0].new_merchant == "Transfer → Auto Lease"

    def test_unknown_destination_stays_nameless(self):
        assert E.match(E.parse_export(self.SMS), [self._row()], account_names={"9999": "X"}).proposals == []

    def test_no_account_map_stays_nameless_as_before(self):
        assert E.match(E.parse_export(self.SMS), [self._row()]).proposals == []


class TestSmsNoteExtraction:
    """When an SMS carries reference fields (bill number, SADAD service, transfer
    ref/IBAN), enrichment keeps them on the transaction's note."""

    def test_al_rajhi_bill_payment_keeps_the_bill_number(self):
        body = "Bill Payment\nFrom:9384\nAmount:SAR 923.11\nBiller:001\nService:STC BILL\nBill:05064478739\nDate:23-11-4 15:04"
        assert E.extract_sms_note(body) == "Biller: 001 · Service: STC BILL · Bill: 05064478739"

    def test_stc_bill_payment_keeps_service_and_number(self):
        body = "Bill Payment (SADAD)\nAmount: 100.00 SAR\nBiller: STC-001\nService: POST\nNumber: 6722162487\nFrom Account: ***0863\nOn: 30/04/26 22:00"
        assert E.extract_sms_note(body) == "Biller: STC-001 · Service: POST · Number: 6722162487"

    def test_transfer_keeps_iban_and_reference(self):
        body = ("Outgoing Funds Transfer Approved\nDebited from Account: 8001\nTo: MUATH ALAS**\n"
                "Amount: SAR 2,500.00\nIBAN/Alias: 7772\n[AlRajhi Bank]\nat 2025-12-21 15:50\nRef: 2BTMS11549789947")
        assert E.extract_sms_note(body) == "IBAN: 7772 · Ref: 2BTMS11549789947"

    def test_a_plain_purchase_has_no_note(self):
        body = "Apple Pay Purchase\nVia: *6070\nAmount: 39.91 SAR\nFrom: Absher 2\nAt: 08/07/25 01:21"
        assert E.extract_sms_note(body) is None

    def test_masked_reference_value_is_skipped(self):
        assert E.extract_sms_note("Bill Payment\nNumber: ****\nAmount: 1 SAR") is None

    def test_card_number_line_is_not_taken_as_a_bill_number(self):
        # 'Number' must be a line-start field, not part of 'Card Number:'.
        assert E.extract_sms_note("POS Purchase\nCredit Card Number: 4897\nAmount: 5 SAR") is None


class TestSameBankGating:
    """An SMS is about a transaction at its OWN bank. It must never match another
    bank's statement row of the same amount — that coincidence used to make the
    SMS ambiguous (two candidates) so it enriched nothing."""

    SMS = _sms_from("STC Bank", "2026-03-12 01:38:33",
                    "Internal outward transfer\nAmount:485.00SAR\nTo:AJITH SIVANUNNI\nAcc:0404*\nAt:12/03/26 01:38")

    def test_stc_sms_names_its_stc_row_despite_a_same_amount_rajhi_row_seconds_away(self):
        stc = E.TxRow(id="stc", timestamp=datetime(2026, 3, 12, 0, 0, 0), amount=485.0,
                      type="debit", merchant="Internal transfer", bank="stc")
        rajhi = E.TxRow(id="rajhi", timestamp=datetime(2026, 3, 12, 1, 38, 25), amount=485.0,
                        type="debit", merchant="Online purchase Apple pay (Domestic)", bank="alrajhi")
        named = {p.transaction_id: p.new_merchant for p in E.match(E.parse_export(self.SMS), [stc, rajhi]).proposals}
        assert named.get("stc") == "AJITH SIVANUNNI"
        assert "rajhi" not in named

    def test_bankless_row_still_matchable(self):
        # When a row's bank is unknown, the gate must not over-restrict.
        row = E.TxRow(id="x", timestamp=datetime(2026, 3, 12, 0, 0, 0), amount=485.0,
                      type="debit", merchant="Internal transfer", bank=None)
        named = {p.transaction_id: p.new_merchant for p in E.match(E.parse_export(self.SMS), [row]).proposals}
        assert named.get("x") == "AJITH SIVANUNNI"


class TestInstrumentGate:
    """A card SMS names the card it moved money on — it must never name a row on
    a different account/card, even at the same amount and instant. Fail-open when
    the row carries no known last-4 (nothing that matches today is lost)."""

    # A credit-card purchase: card_ref -> 4897, names HUNGERSTA.
    CARD_SMS = ("Online Purchase\nCredit Card: 4897\nFrom:1505\n"
                "Amount:SAR 88.74\nAt:HUNGERSTA\n1/3/26 02:08")
    TS = "2026-03-01 02:08:31"

    def _row(self, refs, merchant="Debit - Credit Cards Transactions", tid="t1"):
        return E.TxRow(id=tid, timestamp=datetime.strptime(self.TS, "%Y-%m-%d %H:%M:%S"),
                       amount=88.74, type="debit", merchant=merchant,
                       acct_refs=frozenset(refs))

    def test_card_sms_excluded_from_unrelated_account_row(self):
        # Row belongs to an account whose last-4s do not include the card 4897.
        res = E.match(E.parse_export(_sms(self.TS, self.CARD_SMS)), [self._row({"1111"})])
        assert res.proposals == []

    def test_card_sms_matches_a_row_on_that_card(self):
        res = E.match(E.parse_export(_sms(self.TS, self.CARD_SMS)), [self._row({"4897"})])
        assert len(res.proposals) == 1
        assert res.proposals[0].new_merchant == "HUNGERSTA"

    def test_fail_open_when_row_has_no_known_last4(self):
        # Default rows (no acct_refs) must behave exactly as before the gate.
        res = E.match(E.parse_export(_sms(self.TS, self.CARD_SMS)),
                      [_tx("t1", self.TS, 88.74, "debit", "Debit - Credit Cards Transactions")])
        assert len(res.proposals) == 1

    def test_card_sms_routes_to_the_card_row_not_the_account_row(self):
        # The reported case: an account row and the card's own row share amount+time.
        # The gate removes the account row as a candidate, so instead of a refused
        # contest the SMS cleanly names the card row.
        rows = [self._row({"1111"}, tid="acct"), self._row({"4897"}, tid="card")]
        res = E.match(E.parse_export(_sms(self.TS, self.CARD_SMS)), rows)
        assert len(res.proposals) == 1
        assert res.proposals[0].transaction_id == "card"

    def test_non_card_sms_is_unaffected_by_the_gate(self):
        # A transfer SMS has no card_ref, so a row's last-4 set never excludes it.
        raw = _sms("2026-03-01 01:19:01",
                   "Debit Internal Transfer\nFrom:1505\nAmount:SAR 440\nTo:MOHAMMED ISLAM\nTo:0477\n26/3/1 01:18")
        row = E.TxRow(id="t1", timestamp=datetime.strptime("2026-03-01 01:19:01", "%Y-%m-%d %H:%M:%S"),
                      amount=440.0, type="debit", merchant="محمد", acct_refs=frozenset({"9999"}))
        res = E.match(E.parse_export(raw), [row])
        assert len(res.proposals) == 1
        assert res.proposals[0].new_merchant == "MOHAMMED ISLAM"


class TestCardRefExtraction:
    """Locks the instrument last-4 parsing across the real AlRajhi shapes."""

    def test_extracts_from_every_card_shape(self):
        cases = {
            "Internet Purchase Credit card: 1645 of: 8.99 GBP": "1645",
            "POS Purchase (Apple Pay)\nCredit Card: 4897\nof: 355 SAR": "4897",
            "Credit Card: Payment\nCard: 4897;Credit Card\nFrom: 8001": "4897",
            "Credit Card:Payment\nCard:Visa 7868\nAmount:SR 80": "7868",
            "Online Purchase\nBy:7868 ;Visa\nAt:Amazon SA": "7868",
            "Online Purchase\nBy:9365;mada-Apple Pay\nFrom:1505": "9365",
        }
        for body, expected in cases.items():
            assert E._card_ref(body) == expected, body

    def test_never_reads_account_or_counterparty(self):
        # From:/To:/Acc: are the funding account or the counterparty, never the instrument.
        assert E._card_ref("Debit Transfer Sponsored\nAmount:200SAR\nto:AJITH\nAcc:0404*") is None
        assert E._card_ref("Debit Internal Transfer\nFrom:1505\nTo:MOHAMMED\nTo:0477") is None


class TestCounterpartyAccountGate:
    """Two same-amount, same-minute transfers that differ only by DESTINATION
    account must be told apart by that account — never cross-named, and no manual
    pick. The real case: SR2000 to an external account 6948 and SR2000 to the own
    'Grocery' account 2104, both at 19:42, both naming SARAH ALALMAEE."""

    def _row(self, tid, ts, cpref, merchant):
        return E.TxRow(id=tid, timestamp=datetime.strptime(ts, "%Y-%m-%d %H:%M:%S"),
                       amount=2000.0, type="debit", merchant=merchant, counterparty_ref=cpref)

    def test_transfer_matches_only_the_row_with_the_same_counterparty_account(self):
        a = _sms("2026-03-19 19:42:22", "Debit Internal Transfer\nFrom:3264\nAmount:SAR 2000\nTo:SARAH ALALMAEE\nTo:6948\n26/3/19 19:42")
        b = _sms("2026-03-19 19:42:41", "Debit Internal Transfer\nFrom:3264\nAmount:SAR 2000\nTo:SARAH ALALMAEE\nTo:2104\n26/3/19 19:42")
        rows = [self._row("ext", "2026-03-19 19:42:22", "6948", "ساره"),                   # external leg (generic)
                self._row("own", "2026-03-19 19:42:41", "2104", "Transfer → Grocery")]     # own leg (already named)
        res = E.match(E.parse_exports([a, b]), rows)
        by_id = {p.transaction_id: p.new_merchant for p in res.proposals}
        assert by_id.get("ext") == "SARAH ALALMAEE"    # named by the 6948 SMS, cleanly
        assert "own" not in by_id                       # already named, left untouched
        assert res.coverage["contested"] == 0           # the account splits them — no manual pick

    def test_gate_fails_open_when_the_row_has_no_counterparty_account(self):
        a = _sms("2026-03-19 19:42:22", "Debit Internal Transfer\nFrom:3264\nAmount:SAR 2000\nTo:MOHAMMED\nTo:6948\n26/3/19 19:42")
        rows = [_tx("t1", "2026-03-19 19:42:22", 2000.0, "debit", "محمد")]   # no Acct: note -> counterparty_ref None
        res = E.match(E.parse_export(a), rows)
        assert len(res.proposals) == 1 and res.proposals[0].new_merchant == "MOHAMMED"


class TestMessageId:
    """Newer exports prefix each record with a stable per-message id; it is
    captured, adopted across id-less duplicates, and never collapses two genuinely
    different messages."""

    def _sms_id(self, guid, ts, body):
        return f"----------------------------------------------------\n{guid}\n{ts} from AlRajhiBank\n\n{body}\n"

    def test_guid_captured_when_present(self):
        raw = self._sms_id("B16DD99E-1061-C13F-99F0-7515A9FEBBC4", "2026-08-25 12:46:24",
                           "Credit Transfer Local\nAmount:SR 100\nFrom:DELL TECHNOLOGIES SINGLE LLC\n25/8/26 12:46")
        assert E.parse_export(raw)[0].guid == "B16DD99E-1061-C13F-99F0-7515A9FEBBC4"

    def test_guid_absent_is_none(self):
        assert E.parse_export(_sms("2026-08-25 12:46:24", "Credit Transfer Local\nAmount:SR 100\nFrom:X\n"))[0].guid is None

    def test_id_backfilled_from_the_copy_that_has_it(self):
        body = "Credit Transfer Local\nAmount:SR 100\nFrom:DELL TECHNOLOGIES SINGLE LLC\n25/8/26 12:46"
        old = _sms("2026-08-25 12:46:24", body)                                    # older, id-less export
        new = self._sms_id("B16DD99E-1061-C13F-99F0-7515A9FEBBC4", "2026-08-25 12:46:24", body)
        evs = E.parse_exports([old, new])
        assert len(evs) == 1                                                        # same message collapses
        assert evs[0].guid == "B16DD99E-1061-C13F-99F0-7515A9FEBBC4"               # id adopted from the copy that has it

    def test_different_messages_keep_distinct_ids(self):
        a = self._sms_id("EF473A23-942A-D1FF-D191-372FD00DBF9C", "2026-03-19 19:42:22",
                         "Debit Internal Transfer\nAmount:SAR 2000\nTo:SARAH ALALMAEE\nTo:6948\n26/3/19 19:42")
        b = self._sms_id("438F2635-7F23-8133-D605-2372AA7C9874", "2026-03-19 19:42:41",
                         "Debit Internal Transfer\nAmount:SAR 2000\nTo:SARAH ALALMAEE\nTo:2104\n26/3/19 19:42")
        assert len({e.guid for e in E.parse_exports([a, b])}) == 2                 # distinct messages, not deduped


class TestInternalTransfersAreNeverSmsNamed:
    """A transfer between the user's OWN app accounts must never receive a
    person/merchant name from an SMS — its label is the counterpart account,
    assigned elsewhere. The matcher just declines to name it."""

    _RAW = _sms("2026-03-19 19:42:22",
                "Debit Internal Transfer\nAmount:SAR 2000\nTo:SARAH ALALMAEE\nTo:6948\n26/3/19 19:42")

    def test_internal_transfer_row_gets_no_proposal(self):
        tx = E.TxRow(id="t1", timestamp=datetime(2026, 3, 19, 19, 42, 22),
                     amount=2000.0, type="debit", merchant="محمد",
                     is_internal_transfer=True)
        res = E.match(E.parse_export(self._RAW), [tx])
        assert res.proposals == []
        assert res.skipped.get("internal_transfer") == 1

    def test_same_row_without_the_flag_IS_named(self):
        # Control: identical SMS + row, only the flag differs. Proves the gate is
        # what suppresses the name, not some unrelated matcher rule.
        tx = E.TxRow(id="t1", timestamp=datetime(2026, 3, 19, 19, 42, 22),
                     amount=2000.0, type="debit", merchant="محمد",
                     is_internal_transfer=False)
        res = E.match(E.parse_export(self._RAW), [tx])
        assert [p.new_merchant for p in res.proposals] == ["SARAH ALALMAEE"]

    def test_internal_transfer_still_competes_as_a_blocker(self):
        # The suppressed row must still block its SMS from naming a DIFFERENT
        # same-amount/same-instant row — the bijection safety is unchanged.
        internal = E.TxRow(id="t1", timestamp=datetime(2026, 3, 19, 19, 42, 22),
                           amount=2000.0, type="debit", merchant="محمد",
                           is_internal_transfer=True)
        other = E.TxRow(id="t2", timestamp=datetime(2026, 3, 19, 19, 42, 22),
                        amount=2000.0, type="debit", merchant="سارة",
                        is_internal_transfer=False)
        res = E.match(E.parse_export(self._RAW), [internal, other])
        # One SMS, two candidate rows -> ambiguous -> names neither.
        assert res.proposals == []
