def archives(plans):
    """Current inputs follow templates; archived business evidence must not move."""
    return {identity: plan.get('adopted') for identity, plan in plans.items()}
