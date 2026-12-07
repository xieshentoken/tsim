"""Exact convex polygon clipping for complete native-facet footprints."""
from contact_bernstein import rational,Q


def area(polygon):
    return abs(sum(a[0]*b[1]-a[1]*b[0] for a,b in zip(polygon,polygon[1:]+polygon[:1])))/2 if polygon else Q(0)


def rectangle_clip(polygon,rectangle):
    result=[tuple(map(rational,p)) for p in polygon]
    for axis,limit,sign in ((0,rectangle[0],1),(0,rectangle[1],-1),(1,rectangle[2],1),(1,rectangle[3],-1)):
        limit=rational(limit);previous=result[-1] if result else None;output=[]
        for point in result:
            inside=sign*(point[axis]-limit)>=0;before=sign*(previous[axis]-limit)>=0
            if inside!=before:
                t=(limit-previous[axis])/(point[axis]-previous[axis])
                output.append(tuple(previous[i]+t*(point[i]-previous[i]) for i in range(2)))
            if inside:output.append(point)
            previous=point
        result=output
    return result
