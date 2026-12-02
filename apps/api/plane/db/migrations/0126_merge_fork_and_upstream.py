from django.db import migrations


class Migration(migrations.Migration):
    # Keep the applied identities of both histories. The fork's 0123 and
    # upstream's 0122 through_fields updates are identical state-only changes.
    dependencies = [
        ("db", "0125_token_webhooks"),
        ("db", "0125_reset_project_deploy_board_identity"),
    ]
    operations = []
